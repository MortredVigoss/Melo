# 两级执行详情与桌面短输入框

2026-12-13，基准 3a762056，分支 codex/ui-reading-20261212。用户确定默认一行、先点详情、再点文件，单独框出代码。桌面输入区从两行长到三行，超出在内部滚动。

## 执行链路和边界

已核对 architecture/modules.json、npm run scope 和以下入口。

1. 实时路径由 desktop-ui/features/chat/controller.js 接收 execution_scene，executionPanel.js 的 receiveExecutionScene 缓存当前会话场景，viewThread.js 的 livePreviewHtml、patchLiveRunSteps 读取 chatState 和 liveSceneFor，runSteps.js 的 sceneSteps、renderActivity 生成步骤和操作详情。保留同一 run 中的展开、滚动及键盘焦点。操作还没有成功回执时只展示真实状态，不能推断已改文件。
2. 历史路径由 viewThread.js 的 renderMessageList 调用 executionPanel.js 的 renderSceneReplay、paintReceipts，按消息的 runId 及 currentChat 过滤 scenes。executionDetails.js 的 renderChangeList 此前直接列出每项文件。任务空间 warRoom.js 的 data-war-record 经 recordDetail 进入 renderExecutionDetail，此前直接渲染代码。统一使用原生 details，展开时按操作 ID 取出已完成的 change，交给 renderCodeChange 计算和转义。无场景、会话不符、没有回执时不显示差异。开发任务的 features/development/panel.js 已按详情和补丁分级，保留分页、原始内容及审核路径。
3. 桌面输入由 features/chat/viewComposer.js 的 renderComposerCard 创建两行 textarea，chat.css、surfaceUnify.css 控制间距和高度。controller.js 的 syncComposerTextareaHeight 按计算样式、内容高度和 ResizeObserver 调整，保留草稿、中文输入、工具及滚动。核对 ios/Melo/ContentView.swift 的 chat.composer 为独立的一到四行原生控件，本次按用户指定只缩短电脑端输入。任务空间共享代码需经 ios/scripts/build-scene.py 重建 iPhone 场景资源，由 SceneBridge 验证。
4. 重绘只改临时显示状态。沿现有事件交接到 UI，以已记录的工具结果为界。无新增网络请求、持久化、权限、预算、服务、同步协议或异常处理分支。原有模型、调用上限、审批、取消和失败保护由现有测试覆盖。用临时目录验证真实文件与受控事件，不读写日常账号和聊天，不安装、推送或接入真实模型。

## 验收结果

- 输入区字号 13px，行高 18px，文字区默认 40px，第三行增至 58px，第四行起内部滚动。常规窗口下含工具栏的默认高度约 101px，最大宽度 860px。最窄窗口允许工具区换行，文字区仍限三行。见 .tmp/chat-density-20261014/browser-results.json。
- .tmp/ui-compact-1213/targeted.log 中 12 项通过。实际读写测试在临时目录中替换样式并核对落盘，浏览器用受控事件复现执行。对话 1440、800 和编程 1440、1024、800、390 共六组均通过。见同目录 actual.log、demo.log、step-*.jpg、draft-*.jpg。收起时显示单行摘要，点执行详情只看步骤，点文件才渲染差异。更新中保留展开状态，收起上层后再次展开只看步骤。
- 离线点击预览基于实际截图与元素坐标，覆盖对话、编程、历史回复及长草稿共七组。预览本身在 1160 和 390 宽度下通过切换和点击检查，见 preview.json 和 gallery.log。窄图来自桌面浏览器。
- 共享场景由 npm run build:ios-scene 重建。viewThread.js 引入现有 DOM 更新模块，首次预检查出索引需更新，已运行 npm run generate:module-map 并重跑选定范围。
- .tmp/ui-compact-1213/final-plan.log 和 .tmp/test-runs/run-79Dd4z/summary.json 记录快速档 168/644 个 JS 文件，964 项通过，失败、跳过和取消均为零。Swift 编译及回归、Android JVM/Lint/Debug/Release、共享资源预检、设置浏览器验收通过。没有进行集成档、覆盖安装、真机或真实模型验证。

复查本次范围可在独立分支运行

```sh
set -- desktop-ui/executionDetails.js desktop-ui/executionPanel.js desktop-ui/executionPanel.css desktop-ui/features/chat/runSteps.js desktop-ui/features/chat/viewThread.js desktop-ui/features/chat/chat.css desktop-ui/features/chat/controller.js desktop-ui/surfaceUnify.css desktop-ui/features/chat/runSteps.test.js desktop-ui/chatDensity.browser.test.js desktop-ui/desktopReachability.browser.test.js src/services/chat/executionDetail.test.js ios/Melo/Scene/desktop-manifest.json ios/Melo/Scene/scene.js ios/Melo/Scene/scene.css docs/ui-compact-20261213.md PROGRESS.md MELO_OVERVIEW.md architecture/modules.json
npm run scope -- "$@"
npm run test:plan -- --files "$@"
npm test -- --files "$@"
```
