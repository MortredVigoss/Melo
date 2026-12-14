# Melo · 阅读工作区和任务视图

基于 511f774f，按 12 月 14 日用户选择，1、2、4、5 保留，03 改为侧栏导航和本轮任务网络。界面只使用暗金、深紫、橙色作强调，增删和错误保留语义。工作树独立，未授权推送或覆盖。
- 桌面 app.js 的 render 通过阅读侧栏进入现有 open-view、open-chat、new-chat 等处理，沿用草稿、权限和 provider 控制。共享 viewThread 人物及 composer。手机 ContentView 经侧栏走已有 ChatView、AgentsView、ProjectsView、SettingsContent、KnowledgeView。启动与连接数据不改。
- executionPanel.js 按会话及 runId 选记录，手机 ExecutionWorkspace 通过 SceneSource/mobile.js 进入同一 createWarRoom。taskMap 从 operations、pipeline 的已开始记录按时间投影。回放只控制图的时间和筛选，不修改原始记录、授权或消息，不重放调用。关闭、后台和减少动效停帧。无图形能力保留文字记录。
- 原有 receipt / patch 的归属检查、按需计算与分页继续生效。运行回执只读，审批与编辑分开。验证覆盖投影、交互、编译及浏览器，未用真实账号请求、未安装。

## 12 月 14 日验证记录

- 侧栏与工作区由 desktop-ui/readingShell.js 和 readingShell.css 驱动。模型页宽屏按钮使用 llmConnections.js 原生选择器的同一个 change 入口，窄屏保留下拉。App 内手机首页只在用户提交后创建会话，ChatStore.send 仍是发送入口。ChatView 保留历史记录、审批、模型和草稿。iOS 端 ContentView、WorkspaceOpening、SettingsView、LLMConnections、RunProgressView 负责布局。
- desktop-ui/taskMap.js 和 taskTissue.js 按本轮开始时间聚合，任务详情通过 warRoom.js 进入既有记录。底部完整分类账独立于回放。没有画布时仍可查记录。两端执行配色来自 tokens.css 和生成的 visualTokens.js、MeloTheme.swift。侧栏不加载旧中枢。开场音频、原始人物图、签名和持久化协议未替换。
- .tmp/reading-ui/check-ui.log 的 15 项包含节点投影、回放时序、缩放、按节点过滤、桌面 800×500 到 1440×900、审批让位、折叠改动和 iOS 桥接。chatDensity、language 另有通过记录。xcode.log 为无签名 Simulator build，ios-home.png 为新建 iPhone 17 模拟器画面。evidence.mjs 与 evidence.log 用隔离示例记录在真实桌面网页及 iOS 内置的 Scene/index.html 核验三色和分段选项。没有连接真实模型。手机网页截图不代表真机。
- 首次预检检测到生成地图已过期，补生成。run-nyd94Z 在 Android 阶段因未定位 Java 中止，使用已有 OpenJDK 21、Android SDK 重新按完整清单选择。未操作本机 master 的运行代码或用户数据。

## 任务空间透明合成与收尾

- taskSpaceOrbit.js 按远侧星辰、人物、近侧星辰分层。透明画布每次清空，人物层重置透明度，避免轨道运动影响脸和服装。warRoom.css 与 taskMap.css 清除底块和边框。taskTissue.js 只绘制空间点、细线与信号，去掉节点径向光晕。atomicButton.js / atomicButton.css 和 iOS ExecutionWorkspace.swift 的 AtomicButton 也共用三色，保留点击范围及减少动态效果。任务页与侧栏分工不变。
- .tmp/reading-ui 下的 clean.log 有 10 项针对性检查，alpha.log 有 3 项。run-3DK1tV 报告桌面与手机文案、界面底色、遥测页面样式依赖与视觉令牌共 5 项失败，均修复。run-BZeNrP 覆盖两端任务图和透明合成。之后针对入口复核，entry-red.log 记录修复前三个光点颜色相同，调整后 desktopReachability.browser.test.js 对三色与无光晕的断言通过。
- .tmp/test-runs/run-ME7Nbd/summary.json 为最终快速档，47 个显式文件，2728 项 JS 全过、43 组 Swift 全过、Android JVM / Lint / Debug / Release、设置浏览器验收通过。xcode-final.log 为 iPhone Simulator 编译，native-qa.log 记录渲染反馈，ios-entry.png 是临时模拟器对话页。evidence-final.log 为桌面浏览器与 iOS 内置 Scene 的示例，pack-final.log 为单文件离线回放检查，含按时间出现的模块和步骤、点选、窄屏及零网络请求。离线预览的“最近步骤”跟随示例时钟，应用保留实际任务的完整记录。用户可打开[交互回放](/Users/mortred/.codex/visualizations/2026/10/05/01a10bf3-d7b9-7832-a351-8b0f78e9c552/melo-ui-reading-20261214/Melo-Task.html)。
- iPhone 17 模拟器另做界面点按检查。启动调试参数自动打开时与系统提示框冲突，改用与工作树一致的应用源码副本和单独的 XCTest，等待对话显示后点“打开任务空间”，确认网页和“回到对话”可见，返回后检查输入区按钮可点。团队示例只调用了模型，网络只出现一个橙色节点。见 .tmp/reading-ui/phone-ui/try2.log 和[模拟器截图](/Users/mortred/.codex/visualizations/2026/10/05/01a10bf3-d7b9-7832-a351-8b0f78e9c552/melo-ui-reading-20261214/ios-simulator.png)。此项验证正常入口，未修改调试参数自动弹窗的逻辑。
- 未使用用户数据或真实模型。当前为未提交工作树，尚未进行合并前集成档、Git PP、推送、Mac 或 iPhone 真机覆盖。
