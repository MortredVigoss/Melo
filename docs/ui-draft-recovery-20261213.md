# 对话草稿和代码变更修复

本轮从 UI 分支 `e861c36f` 开始。用户在推送评审拦截后要求修复，沿用已提出的对话隔离方案。索引由 `architecture/modules.json` 和 `.tmp/ui-dual-1213/scope5.log` 提供。下列链路基于实现逐项复核。

## 执行与边界

1. `desktop-ui/app.js:patchSettings/applyBootstrap/handleOpenNewChatHome/handleDeleteChat` → `features/chat/index.js:installChatFeature` → `viewComposer.js:renderComposerCard` 与 `controller.js:handleSendMessage/resetComposerForNewChatHome` → `state.js:resetChatState` 的窗口内编辑状态与 `imageControls.js:selectImageDraft/consumeImageTask/restoreImageTask`。覆盖切换、显式新建、删除成功与失败、未发送的附件与遮罩。删除失败保留缓存，成功后释放本对话的临时状态。测试仅操作虚构聊天。
2. 普通表单、团队按钮及语音或图片任务 → `controller.js:handleSendMessage/handleCreateChat` → `context.js:chatApi` 的新建请求与 `api.js:streamApi` 的发送流 → 接收完成、失败、取消和刷新。捕获发送时的目标、项目、Agent、模型和知识选择，创建失败保留原目标。失败恢复到原对话，已有新输入时保留两份，手动取回再重试。上下文与重试身份随草稿切换。真实服务仍负责持久化、权限、预算和去重。
3. `controller.js:sendSupplement` 与发送结束回调 → 后续消息队列 → 原对话发起补发或退回编辑器。核验同一时刻只发一轮、忙碌时不出队、延迟响应、失败和中断。有效 done 为交付界线，之后的断流不触发重新发送。
4. `src/development/process.js:requireSuccess` → `git.js:createGit.diff` → `service.js:details` → `src/http/developmentRoutes.js` → `desktop-ui/features/development/panel.js:patchFor` 和剪贴板。保留原始换行及尾部空白，真实临时 Git 仓库解析验证。仍使用既有隔离、限额和错误处理，不改变授权判定、导出或真实仓库。
5. `ios/Melo/RunProgress.swift:ReplyPatch.presentation/links` 读取已有回执和回复，确认 Git 新建标记、文件头与完整路径，无法确定时独立展示。覆盖同名文件、真实 b/ 子目录和多文件。没有新增共享协议字段。验证止于模拟请求、浏览器、Swift 与集成构建，不调用付费模型、不读用户容器、不推送、不安装。


## 复现与修正

- 高。旧对话在新对话输入期间失败，正文、附件与图片参数曾在同一框中错配。改由 `drafts.js:selectEditor/editorFor` 按对话切换，`returnFailedDraft/recoverDraft` 在编辑框已有新内容时保留失败记录。切换时同时还原重试身份、参考图、裁切及遮罩，切换本身没有发送行为。附件读取使用 `draftDestination`，删除成功才作废。
- 高。总览团队发送现在先创建新对话，使用本次选择的项目、Agent、模型、知识。若创建失败，不离开总览，不借用之前的会话。主动新建清空临时图片设置，保留已有对话的草稿。
- 中。补充消息保留原会话与轮次，正在发送时等候下一个可用时机。延迟回执不改另一轮队列，失败内容退回原会话。图片遮罩在创建时检查窗口内的 32 MiB 字符预算，超额时提示用户，不静默移除已有遮罩。
- 中。有效完成事件一到就结束流读取，避免后续连接错误恢复已交付请求。无效终态仍按中断处理。保留 Git 补丁原文中的尾部空行，用临时仓库执行 `git apply --check --reverse`。iPhone 对新增文件同时检查创建标记、Git 路径头及目标，无法确认时不自动配对。
- 已调整原来假设输入框跨对话共用的用例。新测试先断言目标对话为空，再在该对话手动输入相同正文，保留发送与请求身份断言。失败时已有新输入的用例先检查原稿不被覆盖，再手动取回并检查原请求和未送达补充文字。

专项证据在 `.tmp/ui-dual-1213/`。修复前 `red5.log`、`redswift5.log` 和 `races5.log` 可复现问题。修复后 `green5b.log` 56 项桌面专项、`git5.log` 20 项服务测试和 `swift5.log` 的 RunProgressTests 通过。使用独立数据和模拟发送，在真实浏览器 800×500 窗口操作两次切换，输入完整且请求计数为一。见 `browser5.log` 和 `editor-check/newer.png`。

可用 `node --test desktop-ui/features/chat/controller.test.js desktop-ui/imageControls.test.js desktop-ui/developmentPatch.browser.test.js src/development/service.test.js` 复核。手机侧用 `python3 ios/scripts/test.py --suite RunProgressTests --skip-js --skip-renderer` 单独复核路径归属。

临时 iPhone 17e 模拟器的 `testCompactExecutionDisclosures` 和 `testCompactExecutionLargeText` 均通过，见 `check-ui5.log` 与 `check-ui5.xcresult`。快速档 `run-NzHBjK` 暴露重复的中断错误处理。保留原本地化断言，改用统一的流末中断路径，忽略无效终态与其他请求的完成事件。`transport5.log` 的 64 项专项测试通过，包含异常终态、中断提示和真实浏览器操作。

补丁额外验收见 `clipboard5.mjs` 与 `clipboard5.log`。通过临时 Git 仓库生成带有末尾空白上下文的实际变更，在浏览器中展开候选改动和原文，点「复制全部」，在测试剪贴板截取写入值。逐字比对原始差异，通过 `git apply --check --reverse`。未读写系统剪贴板。

首次修正后的快速档 \`run-MSgASp\` 通过。集成档 \`run-7Vy1If\` 的 5,395 项 JS 与 43 组 Swift 通过，但设置页验收中，窄屏发送虽已保存回复，浏览器等待请求完成超时。收到有效终态后，在响应正式结束之前主动取消读取可复现该问题，见 \`red5d.log\`。改为交付立即生效，后台等待 HTTP 自然结束，忽略后续错误与事件，连接未收尾时最多等待两秒。保留原有 30 秒浏览器验收时限、请求成功、回复落盘和页面显示断言。

`transport5d.log` 中 65 项专项通过。在 320×740 的独立 Chrome 页面和回环接口间额外模拟 12 次真实 HTTP 请求，见 `stream-browser5.mjs`、`stream-browser5.log`。十次不同延迟的收尾均正常触发请求结束，随后到达的事件没有再次交付。完成后断线或卡住也都只交付一次，卡住的请求在 10 毫秒内返回测试结果，约 2 秒后后台清理。此耗时仅用于本机模拟。

## 与并行主线的边界

本轮修复针对独立 UI 候选的评审。验证中本机 master 前进到 `bf3ac51e`，共同起点是 `bedbf460`。在临时副本按文件做三方比较，`overlap5.log` 显示聊天控制器、回执解析、输入框、测试与开发补丁等有重叠，未改变任一分支的历史。将来合入时要保留主线已有的团队计划和图片请求重试身份，并与本分支的草稿归属及完成后收尾逻辑逐项核对，随后重新生成共享资源。本次测试不代表两个分支已合在一起通过验收。

## 最终回归

快速档 run-5y47EC（1,670 项 JS 通过，0 项跳过，24 组 Swift 通过）、集成档 run-YGNmdY（5,396 项 JS 通过，0 项跳过，43 组 Swift 通过），两档均零失败。Android 构建和检查、设置浏览器验收均通过。回执在 `.tmp/test-runs/<运行编号>/summary.json`。集成基线 `4ce01ce6`，覆盖全部 645 个 JS 测试文件。未调用真实付费模型，未做真机或已安装版验收。本轮修复后未再运行 Git PP，未合并、推送或覆盖安装。
