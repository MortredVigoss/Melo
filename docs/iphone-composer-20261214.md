# iPhone 输入区与键盘 · 2026-12-14

71 版首页路径为 MeloApp → ContentView → HomeView。上下两处弹性空间把输入框推离底边，且多行输入没有焦点绑定或收键入口。历史和新建对话通过 ConversationWorkspace 或 openChat 进入 ChatView。输入框之后还排了独立的提示和收键行。

修复边界为两处 SwiftUI 输入区的安全区布局、手势、切换焦点和本地 XCTest。首页草稿仍为 ContentView.homeDraft，提交走 newChat → composerDrafts → send。会话输入仍走 chatID 对应的 composerDrafts、scheduleDraftSave 与 flushDrafts；收键不提交、不清草稿，不改变补充、鉴权、审批、图片、计费、外部请求或持久化协议。没有共享渲染变更，Mac、Android 不复用这两个 SwiftUI 视图。验收使用隔离模拟器和离线会话，账户和真实模型不在范围内。

## 行为与验证

HomeView 使用独立焦点，背景占据剩余高度。两处输入区距底部安全区或系统键盘 6 pt，收键图标的实际点击区域为 44 × 44 pt，不再在面板下新增整行。点背景、点消息区或向下滑也可收起，手势不挂在输入框上。会话的核对提示在未编辑时位于面板上方。

隔离目录 codex/melo-kbd-1214 的 .tmp/kbd 包含 scope72.log、red.xcresult、first.xcresult、second.xcresult。71 版首页没有独立焦点控件，对话页文本框底边离屏幕下边 117.7 pt。72 版在 iPhone 17 Pro Max 上实测首页和对话输入框底边分别为 49、100.3 pt，包含 34 pt 系统区、面板内边距及会话操作行。候选条位于 610 pt，按键从 655 pt 开始，最终断言以系统输入面板顶部校验。两处都点按收键、点背景、下滑收键，折返后保留 draft 且回到底部。版本升至 0.7.24 (72)，用户明确要求合入、推送及原位覆盖。

最终界面验证记录为 .tmp/kbd/measure.xcresult。使用中文输入面板的可访问边框收紧候选区判断，首页、会话、开场后输入 3/3 通过。已将相同的 Swift、UITest 和 Xcode 工程改动移至发布工作树 codex/melo-task-ui-1214，后续整批检查在该目录运行。

## 提交前验证

窄屏 iPhone 17e（390 × 844 pt，iOS 26.4）亦通过首页与会话 2 项操作检查，记录在键盘工作树 .tmp/kbd/narrow.xcresult。大屏和窄屏均使用隔离的模拟数据。手机 71 版已通过无线两次完整备份，共 1,074 份文件逐项一致，72 版已验签。模拟器测试未改动用户数据。

发布工作树按 .tmp/ui-release-1214/verify72.sh 的完整 11 文件清单先执行 npm run test:plan 与 npm test -- --files，再执行 npm test -- --base e56d0aae。run-4SQooc 和 run-yrOo8H 均通过 5,784 项 JS（零失败、零跳过）、43 组 Swift、Android JVM / Lint / Debug / Release 和设置浏览器。两档均完成 9 个阶段，真实安装、远端 CI 与发布检查另记。
