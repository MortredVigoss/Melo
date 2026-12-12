# Melo 阅读布局、人物与执行记录

用户选定 A 统一组件 + B 阅读界面 + C 编程侧栏。[审计依据](ui-audit-20261212.md)中 12 项为本轮边界。基于 4ce01ce6，开发在 codex/ui-reading-20261212。用户追加 Mac 人物姿态、可展开的运行记录与红绿改动预览，授权 Git PP 和仅 Mac 保留数据覆盖安装。

执行链路与停止点

- 桌面 app.js renderPage → features/chat/viewThread.js renderRegularChatPage 和 viewComposer.js renderComposerCard → composerOverlays.js installComposerOverlays / modelPresentation.js renderModelPicker。保留表单所属与原 data-action，草稿及选择状态仍归 chatState 管理。app.js renderCodePage 复用原工作区和任务、审批、文件视图，仅增加本地显示状态。历史、项目、知识和检索从 renderChatsPage、renderProjectsDetailView、renderArtifactsPage、renderSearchPage 到 surfaceUnify.css。项目确认只呈现原操作，退出确认不提交。
- 模型和设置由 renderModelPage → llmConnections.js renderLlmConnections、settingsEdit.js renderEditActions 生成。沿用现有选择事件、编辑锁、冲突与错误提示，不触碰令牌、密钥、表单的实际保存或激活流程。输入错误沿原 handler 显示，不增加静默重试。
- iOS ContentView.swift ChatView → ConversationControls / ImageComposerBar / ConversationPortrait。保留 ChatStore 发送、取消、语音、导入失败恢复及四档定时。ProjectsView、KnowledgeView、AgentsView、SettingsContent、LLMConnectionsView 共用标题与操作顺序。旧模型配置与 Keychain 读写入口不变。
- 审计到页面布局、交互委派和原本业务处理边界。未修改模型调用、工具权限、预算、网络重试、存储与同步契约，不追踪底层服务，不在正式数据上验证。Android 无共享布局改动。覆盖桌面窗口、菜单键盘/点击、数据状态、iPhone 模拟器与较大字号。iPhone 不安装；Mac 发布回执与原生验收另记。

## 运行和视觉行为

- 主页、会话、设置和搜索使用已有黑金烟色玻璃。surfaceUnify.css 统一同级控件高度和页边距，历史记录缩略过长的摘要。项目删除进入独立确认态，取消仍回到原项目。模型页读态收起连接参数，存在多条连接时输入栏保留账号名。五语文案通过 translations.js、native-translations.js 和 build-interface-languages.js 更新。
- desktop-ui/features/chat/controller.js 接收 execution_scene 事件，经 executionPanel.js:receiveExecutionScene 和 viewThread.js:patchLiveRunSteps，交给 runSteps.js:renderActivity。只展示已有的公开阶段、工具状态、参数摘要。不会发起额外模型或系统调用。任务空间仍可查看原始记录，长文本和表格可独立滚动。
- src/tools/executionObservation.js:observeTool → src/shared/executionScene.js:applyExecutionEvent → executionDetails.js:renderChangeList / renderCodeChange。内置文件新建、覆盖、替换成功后使用已脱敏的变更记录，按操作而非路径关联，在展开文件时才计算行差异。历史回复通过 metadata.runId 关联，当前聊天和操作 ID 均需匹配。开发任务的候选改动通过 features/development/panel.js 与 renderPatchLines 直接呈现补丁。
- 红减绿加和左右行号并存。局部替换的行号从片段开头算起，长内容沿用上游截断标记。比较超过 25 万个行对时保留相同首尾并显示大段替换，预览超过 400 行只展示首尾。未返回文件变更的命令没有行差异，未获审批、失败和取消的操作不显示成功文件。没有增设文件监控或权限。
- 人物沿用确认过的四档资源，未替换原画。连接元数据和本轮有效档位仍决定外观，没读到时默认中档。conversationPortrait.js 的姿态由发送、首段文本、输入和结束后 30 秒控制。最高档的 idle、think、work 分别对应双手向下、正面竖直和侧脸斜向。viewThread.js 预置 3 对本地静帧，chat.css 通过单个姿态属性切换整对图层。轮廓只变亮度，没有跨姿势形变。其他档位保持星辰、原有头发层和轻呼吸，减少动态偏好继续有效。

## 验收记录

本地工作副本 codex/ui-reading-20261212 的 .tmp/ui-reading-1212 目录保存现场截图和日志。专用测试聊天与临时文件无日常用户内容。

- proof.cjs、proof.log 和 12 张姿态截图。实际浏览器查看四档三态。Ultra 连续 96 帧读取层数、加载状态、URL 和边界，两张匹配且位置一致。该检查验证合成与状态，没有宣称高分辨率重绘或生成挥剑中间帧。
- actual.cjs / actual.log 调用真实 file_read、file_edit 工具改写临时 CSS，检查写回文本，经观察记录和合成的运行阶段展示在对话 1440、800 和编程 1024 窗口。展开差异的绿色行与磁盘相符，追加事件后仍打开。desktopReachability.browser.test.js 覆盖已保存回复及转义，liveRun.browser.test.js 覆盖模拟模型流与补充输入。没有接入付费真实模型，也未在日常工作空间写文件。
- signed-*.png 为 iPhone 模拟器的页面和较大字号。Mac 覆盖和签名后的原生启动另验。未接入实体手机，未进行真机、跨设备同步或长时间功耗验收。
- 可从仓库根运行 node --test desktop-ui/desktopReachability.browser.test.js desktop-ui/liveRun.browser.test.js desktop-ui/features/chat/runSteps.test.js desktop-ui/features/chat/turnPresentation.test.js 和 npm run test:settings-design。Mac 需现有 Android SDK、JDK 21 和 Xcode。快速档对本次修改文件执行 npm run test:plan 与 npm test -- --files，集成档用 npm test -- --base 4ce01ce6。
- 初次预检发现本机环境未带 JDK 路径。提供现有 JAVA_HOME 和 ANDROID_HOME 后修复了动作注册、翻译与密度检查。设置验收发现同模型多账号时连接名被隐藏，已恢复，五账号验收通过。原测试的连接 ID、全局默认、界面显示三项核对均保留。

两档结果保存在 .tmp/test-runs/ 对应子目录的 summary.json。快速档 run-jhPLtR（JS 3155 通过、0 失败、0 跳过），集成档 run-VICys0（JS 3155 通过、0 失败、0 跳过）。

## 2026-12-13 推送前评审和修正

0b8bea61 的 Git PP 推送前评审为 C，已阻止该次推送。以下修复在原范围内继续完成。评审日志位于主工作区 .tmp/ui-mac-20261212/pp.log，本机开发证据位于分支 .tmp/ui-reading-1212/。未经用户再次明确要求，不重跑 Git PP。

- 图片草稿独立于发送表单。imageControls.js:validateImageDraft 把错误字段所在的工具层和裁切组选项打开并显示校验错误。desktopReachability.browser.test.js 实测数量 2 按回车零提交，输入 21 收起后点击发送能重新定位，修正后发送表单只触发一次。验证止于界面提交，未向线上模型发送。
- features/development/panel.js 按任务和版本核对补丁。展开后 executionDetails.js:renderPatchLines 每页最多生成 160 行。原文在需要时装入只读文本框，复制失败可手动复制。extraqa.log 验证一万行的折叠状态零代码行、首屏 160 行、翻页和原文一致。runSteps.test.js 覆盖 SQL 注释与文件头标记。
- app.js:renderCodePage 使用与普通对话相同的 thread-scroll-region。工作区展开按钮同时列出待确认和待核对计数。extraqa.cjs 用 130 条样例消息验证追加历史后保留位置、回到底部后跟随长回复、提交延迟时没有虚构的运行步骤。runSteps.js 仅在有记录时显示执行状态，未收到事件时沿用会话阶段提示。
- conversationPortrait.js 观察当前滚动区域，宽内容进入视野时避让，滚离时恢复。不同消息独立保留排版宽度。extra.log 覆盖可见范围转换，proof.log 与 actual.log 为复核后的记录。
- 代码修复 cc011596。快速档 run-Otmw3V（JS 3156 通过、0 失败、0 跳过）、集成档 run-zDK21H（JS 3156 通过、0 失败、0 跳过）。两档从 4ce01ce6 计算本次全部改动，命令与上文相同。现场验收不涵盖实际云模型及 iPhone 设备。
