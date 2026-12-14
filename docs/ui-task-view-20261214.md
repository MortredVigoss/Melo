# Melo · 阅读工作区和任务视图

基于 511f774f，按 12 月 14 日用户选择，1、2、4、5 保留，03 改为侧栏导航和本轮任务网络。界面只使用暗金、深紫、橙色作强调，增删和错误保留语义。开发阶段使用独立工作树。发布授权及实测另见文末。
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

## 12 月 14 日双端发布

- 用户本轮明确指定普通 git push、合入 master 和 Mac / iPhone 保留数据覆盖。本次从 origin/master 的 df60746e 检查待推范围，主线已提交修复至 e10f75da，UI 提交 6bc0bc50。之前 511f774f 的审查结论与修正记录保留，本轮没有申请重新评级。主工作目录另有在改的功能，禁止夹带。
- iPhone 工程 build 70 递增至 71，保留 0.7.24、原 bundle ID、签名团队、钥匙串访问与数据协议。启动仍经 MeloApp、ChatStore、ContentView。devicectl 先完整读回容器并校验，再对同标识应用原位安装，安装后与启动后复查持久记录。账号和密钥只查本机指纹或可验证的访问组，不上传明文。
- Mac 由 release:verify、install-desktop-app.sh 和 desktop-app/main.swift 绑定工作区，沿用安装前 MeloDataHome 的实际位置。先比对用户目录备份，安装和启动后分别检查差异。工作树隔离，验证进程使用独立 MELO_HOME。未使用外部付费模型。
- 证据索引为 UI 工作树 .tmp/ui-release-1214 及 .tmp/test-runs。安装、实机、远端状态以最终回执为准。

### 版本与合并前核验

- 本批 48 个文件快速档 run-keO6D0 通过 2750 项 JS。随后 UI 工作树以本机缓存按锁文件重建依赖，521 个版本全部匹配。首次 npm test -- --base df60746e 的 run-V326Wl 有 2 个桌宠原帧测试因独立工作树缺少素材路径失败，未进入安装。设置 MELO_PET_ASSETS_DIR 指向主项目同级 desktop-pet-assets，核对 1,590 份素材及两组各 106 条动画并通过 2 项专项回归。
- 同一基准重跑 run-rvR06K 通过 5782 / 5782 项 JS，跳过 0，Swift 43 组、Android、设置浏览器通过，未执行阶段 0 个，隔离复测 0 个文件。Mac 和 iPhone 安装前均有私有备份，手机两次完整读取 1,074 项逐文件一致，已按原访问权限签名。构建与安装分开留证。

### 安装时发现的工作区审批问题

- e56d0aae 已快进 master 并推送。71 版 iPhone 已无线原位安装。首启前 1,054 个持久文件全部一致，启动后只有 2 个 JSON 序列化和 1 个生命周期日志变化。19 段聊天、233 条消息、6 个 Agent、27 张原图与设置保留。未读取钥匙串密钥明文，未调用真实模型。
- 初次 Mac 发布检查在 scripts/smoke-desktop.js 以明确请求查看当前工作区 Git 状态时失败。/api/chat/send/stream 经请求路由调用 chatActionPlanning.js 的 planCommandAction，历史严格匹配未识别自然语言范围，导致没有生成审批。仅在明确 run/execute 的 git status 请求中识别当前工作区后缀，沿用现有权限、项目与待批模板，不直接执行。否定句、额外路径、参数和复合命令仍不自动排队。requestRouting.regression.test.js 针对性检查从 39/40 到 40/40。外部服务和付费调用不在范围。

- 工作区审批修复沿用原 desktop smoke 和外部服务夹具，两个请求均停在待审批。快速档 run-BTeplK 因休眠发生超时，10 份受影响测试经运行器隔离复测通过。证据在 .tmp/ui-release-1214/command-review。
- e56d0aae 远端 Linux 回归中，未登录提示被计入输入区高度。本地用空 CODEX_HOME 复现，改用临时配置分别测试未登录提示与已配置的 101px 输入区，原高度、滚动及草稿断言保持。run-LW0Bm8 单项通过。Android 工作流忽略安装脚本后未生成共享测试的原生依赖，现按同仓做法显式执行 build:native。未改用户的模型配置及 Android 应用。
