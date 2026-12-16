# 桌面控件、标题留白与单一任务入口审计

2026-12-13，以 bedbf460 和 docs/ui-reading-20261212.md 的编程样例为基线。工作副本 codex/ui-reading-20261212，隔离样例数据。使用 architecture/modules.json、npm run scope 和实际渲染调用核对以下范围。

## 路径和问题

1. 重复入口。desktop-ui/app.js 的 render → renderPage → renderCodePage 或 features/chat/viewThread.js 的 renderRegularChatPage → features/chat/viewComposer.js 的 renderComposerCard 同时输出 renderExecutionPanel 和 atomicButton.js 的 renderAtomicButton。executionPanel.js 的 syncExecutionPanel、receiveExecutionScene → paint 又输出同一 toggle。保留输入栏常驻按钮和独立面板的单一入口，仍由原事件委派进入 setOpen、updateButtons 和 warRoom.render。验收范围包括无任务、执行中、完成、历史切换、回看和主动关闭，不能让执行事件自动开窗。历史消息的 replay 绑定特定 runId，和当前任务切换不同。
2. 容易误读的文件数。src/services/workspace/workspaceSnapshot.js 的 buildWorkspaceSnapshot 从缓存目录树的 filePaths.length 得到工作区文件数，无目录时为零。app.js 的 renderCodePage 读取 uiState.bootstrap.workspace、activeChat、activeProject、approvalQueue 和 inspectorOpen。替换模式标签，只有正数显示工作区文件数，实际修改记录继续来自 executionDetails.js。工作区展开、待确认和待核对计数保持。
3. 同级控件混用圆角，标题与元信息贴合。index.html 依次加载 tokens、基础和功能样式、neuralGlass、surfaceUnify。buttonStyles.js 的 applyButtonStyles 将操作类区分为四类。核对设置和模型、知识库、历史、项目、Agent、工具、搜索、对话和编程工作区的标签、按钮和标题间距。扫描所有桌面样式中极大圆角，再用浏览器读取最终尺寸。图像、旋钮、粒子、头像、指示点和滚动轨道保留原有语义形状。

## 边界

沿 UI 渲染、语言表、任务布局到用户主动点击后的开合为止。只读当前场景、聊天与工作区摘要，不增加持久化、网络、权限、预算或工具调用，不改变异常处理和跨端协议。检查共享场景打包与五语资源一致性。iPhone、Android 原生外观、真实付费模型、正式工作空间编辑及覆盖安装不在本次范围。浏览器证据保存在 .tmp/ui-geometry-1213/。

## 首轮复查

66 组页面与状态检查中，宽屏只有滚动条、头像、动画与开关等圆形例外。另在 390 像素宽的编程样例观察到工作区换到第三行，在 1024 像素的执行样例观察到 app.js 的 render 和定时更新输出的 neural-activity 与导航重叠。两处限于 surfaceUnify 的布局处理。只在有 live-record 且无待授权时去掉导航上重复的提示，保留活动卡和计时，未修改权限、等待与后台任务。

## 扩展到同排按钮及上下间距

从样例的最终计算值回溯。app.js 的 renderPage → agentsFeature.renderPage 或 renderModelPage / llmConnections.js 的 renderLlmConnections 输出 40px 表单和 36px 同排按钮，旧级联中输入选择器优先级更高。renderArtifactsPage 的说明紧接 inline-actions，customizeFeature.renderPage 的操作行紧接 list-stack。仅改 desktop-ui/surfaceUnify.css 和已纳入本轮回归的浏览器测试。features/chat/viewComposer.js 的 thinkingLabel 在完整重绘后会与 executionTiming.js 的 renderExecutionTiming 同时显示秒数，已有明细和计时时收起重复的一行，不收起审批提醒及无记录的阶段提示。

## 最终验收

| 对象 | 调整结果 | 实测情况 |
| --- | --- | --- |
| 任务入口 | 输入栏的原子图标保留，运行行移除重复文字按钮 | 2 组普通对话、4 组编程场景都只有一个当前任务开关，初始关闭，可打开再关闭 |
| 编程页 | 标题与标签间隔 12px，标签与操作按钮 32px 高、8px 圆角 | 390、800、1024、1440 宽均可点击工作区，零文件省略计数，非空显示工作区文件数，审批额外占行时保持可读 |
| Agent、模型连接 | 选择框及旁边操作均为 40px 高、8px 圆角 | 同行控件中线一致 |
| 设置、搜索、项目、知识库、技能、附件、审批和记忆 | 共用直边圆角，分开说明、操作、列表 | 24 份桌面样式，保留的 999px 圆角仅用于滚动条、滑轨和开关。卡片、弹层和点击区按职责保留尺寸 |

浏览器验收覆盖 30 类页面和交互状态的 66 组截图，记录 2357 个元素样本，含重复视口中的同一控件。没有发现整页横向溢出。统计排除开关及神经网络绘图。额外 6 组使用临时 CSS 文件真实读取、替换和回读，运行阶段和文件数由受控样例提供。结果见 .tmp/ui-geometry-1213/checked 的 metrics.json、actual.log、audit.log、对应截图及原始几何记录。9 个桌面预览视图在 390 和 1160 宽度切换，共检查 26 张次。没有覆盖每种数据组合、付费模型或真机。

最终快速档 run-xtLRZt 通过 2356 项 JS 测试，零失败、零取消、零跳过。设置浏览器验收、Android 检查、共享场景与资源生成检查通过。 .tmp/test-runs/run-xtLRZt/summary.json 和 .tmp/ui-geometry-1213/quick.log 为最终回归记录。首轮 run-J9xGFG 为同排对齐前的基准。本轮在开发分支交付，不合并、不推送、不安装，集成档留在合入前运行。

可重复执行的检查

```sh
node --test desktop-ui/chatDensity.browser.test.js desktop-ui/language.browser.test.js desktop-ui/executionPanel.test.js
npm run test:plan -- --files $(git diff --name-only bedbf460 -- desktop-ui ios) docs/ui-geometry-20261213.md PROGRESS.md MELO_OVERVIEW.md
npm test -- --files $(git diff --name-only bedbf460 -- desktop-ui ios) docs/ui-geometry-20261213.md PROGRESS.md MELO_OVERVIEW.md
```
