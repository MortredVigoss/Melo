# Mellow 合并后复核与修复

## 源码、方法和范围

基于 master `9d4442df`，父提交为架构 `ad5f54c4` 和 UI `91e0f1ae`。先读规范、总览、两边交接和过往报告，对照模块地图与共同基线以来的 273 个变动路径、合并时报告的 21 个冲突路径及两个父版本的实际实现。证据目录 `.tmp/mellow-merged-9d4442df-20261214/`。原有 `MELO_OVERVIEW.md` 的其他交接和未跟踪文件保持原样。

## 修改前执行链路和边界

1. 桌面补充。desktop-ui/features/chat/controller.js 的 handleSendMessage → sendSupplement → api.js 的 postSupplement，服务端 src/http/chatRoutes.js 的 handleChatRoutes → src/services/chat/supplements.js 的 beginSupplements、addSupplement、takeSupplements、endSupplements。按 home、chatId、requestId、supplementId 与 afterId 绑定请求、队列、已用 ID 和限制。src/services/chat/execution/invokeModelNode.js 读取用户增补，sendChatMessage.js 的 appendUsedSupplements 和 turnLedger.js 的 completeChatRun 在同一次更新中落盘。回程经过 streamApi → turnPresentation.js 的 deliveryPhase → reconcileTurn → turnDelivery.js 的 settleSupplements → drafts.js 的 returnFailedDraft、reconcileNotes 或 scheduleFollowUp。核对 409、413、SSE 先于 HTTP、未知或相互矛盾的回执、切换会话、新草稿、失败时的独立找回。不改变模型授权、累计容量、图片计费确认或已有手动重发语义。
2. 自动续发。controller.js 的 continuationTarget / scheduleFollowUp → handleSendMessage → src/services/chat/requestContract.js 的 validateChatRequest、chatRequestFingerprint → sendChatMessage → turnLedger.js 的 beginChatRun → executeChatTurn 的 verifyTarget → updateStateAtomically。读取 bootstrap.js 的 getDesktopBootstrap 与 conversationSelection.js 的 continuationKey、会话历史和请求标识。核对其他窗口先行发送、同请求重放和参数冲突。目标改变应在用户消息写入和调用前返回 CONTINUATION_CHANGED，前端保留待核对内容。边界为桌面聊天的 HTTP 与 SSE，核对其他调用方兼容，不改变手机同步线协议。
3. 桌面存储。src/state/stateStore.js 的 readCommitted → updateStateAtomically → persistStateAtomically → prepareCommit → publishManifest → src/memory/checkpointer.js 的 pruneThreadCheckpoints。覆盖同一 home 的 state.json、previous-state.json、不可变线程、暂存计划、SQLite 写锁、缓存与清理。核对常规轮换、替换的前代和写入失败，禁止用无关历史授权清除。提交前冲突须保留旧文件，提交后清理失败须保留已提交状态。只在独立临时数据上注入故障。
4. 复核交叉影响。比对主线与两父的冲突处理、历史 D 和 UI 的未决项，检查共享权限和交付核验、内容与界面、iPhone 生成物。覆盖共享核心、压缩、预算、审批、超时、取消、无进展及端间契约的回归。对无改动的平台实现以协议、构建和自动化测试为止，未逐行重读所有样式、生成代码及第三方库。外部模型、用户真实历史、已装应用、物理设备和整机断电不在这次本地验证中。未触发 Git PP 或发布。

## 发现与处理

- 高风险，存储完整性。stateStore.js 的 prepareCommit 曾只比对修订号、会话 ID 和索引摘要。外部恢复的另一份清单即使拥有不同的聊天内容，也可能在保存设置时被轮换掉，关联线程随之消失。现在每次提交记录预期前代清单的 SHA-256。轮换时只按匹配的前代回收。遇到旧版无绑定、意外替换或上次中断留下的未绑定备份，preservePredecessor 在同一 backups 目录中以内容摘要命名，独占硬链接保留原件，未确认前不据此清除线程。普通连续写入仍只保留当前和前代，两者检查点数由测试确认。
- 高风险，依赖补充丢失。controller.js 的 sendSupplement 收到 413 后移除了超限条目。后继条目可能因缺少前驱得到 409，随后被单独发送。如今服务端标记该轮需核对，桌面也保留容量拒绝标志，不因为先后顺序不同自动重发。SSE 先返回未用的 ID 时，HTTP 仍在途也要检查新的编辑。
- 高风险，跨窗口续发。此前两个窗口使用相同模型、角色时，另一窗口发出新问题并未改变 continuationKey。桌面自动续发增加可选 continuationOf，保留在断流重试和请求指纹中。executeChatTurn 对读取快照与写入快照各核对一次，要求父请求仍是最后一条已保存的成功回复。已完成的同请求重放从账本直接返回。显式手动新请求及旧调用方不增加指纹字段。过期续发即便发生在断线重试也移除旧目标，文字作为原会话的独立草稿。
- 中风险，回执冲突。turnDelivery.js 的 supplementReceipt 校验保存标志、已用与未用 ID、顺序对应的原文及矛盾记录。争议内容保留，其他已明确消费的补充不再出现，避免重复执行。对旧的无 ID 文本协议保留原有兼容行为。

## 复现和首轮证据

`red.log` 复现 10 项，`mixed-red.log` 再现两个组合场景。修后 `positive.log` 验证同源续发、重放和容量缺口，`storage1.log` 核对连续轮换与恢复。首次跨模块测试在沙箱中因回环监听 EPERM 失败，见 `focused.log`。在隔离测试 home 允许本机服务后，相同范围 `focused-local.log` 的 596 项全部通过，含真实浏览器和模拟提供商。截图 `supplement-sent.png`。测试组有重叠，数量不相加。

## 扩展审计范围（修改前）

合并后仓库静态检查出现两项新增命中，见 `audit-red.log`、`audit-red.md` 与 `scope-ui.log`。两个位置均来自 UI 父提交，前面的消息与存储修复没有改动这两个文件。对照 `docs/audit/inventory-2026-10-27.json`，规则和基线不改。

- H14。desktop-ui/imageControls.js 的 renderImageTaskControls、setImageOptionsOpen、syncImageOptions 写入 hidden 属性，受 styles.css、neuralGlass.css、surfaceUnify.css 的显示规则影响。核验浏览器窄屏与宽屏、Escape 和草稿不变。止于 DOM 的实际可见性，不改动发图引擎、网络或计费参数。
- H18。ios/Melo/RunProgressView.swift 的 ReplyPatchView.body 根据 patch.presentation、page 和行数生成页码，读 ios/native-translations.js 经 scripts/build-interface-languages.js 生成的 Localizable.xcstrings。核对五种语言的整数占位、上下页操作和全文复制。生成或检查失败按非零退出处理。止于目录一致性、Swift 逻辑套件与模拟器目标编译，未在真机运行辅助朗读。

## 静态问题和合并结果

- H14，桌面图片参数区。移除 surfaceUnify.css 中隐藏规则的 `!important`，保留选择器优先级。chatDensity.browser.test.js 在 390 像素宽度展开参数并按 Escape，核对实际隐藏和草稿保留。宽屏交互另由 desktopReachability.browser.test.js 覆盖。
- H18，iPhone 补丁分页。ReplyPatchView 使用本地化页码，增加辅助朗读标签。五语目录的 2525 个原条目逐个核对键和值，只新增两个条目。生成器调整了排列顺序。原静态基线两次检查均无新增命中，见 `audit.log`。
- 以 bedbf460 为比较起点，架构独改的 166 个路径和 UI 独改的 62 个路径在 9d4442df 中均与对应父提交一致。两边都改过的 30 个路径中有 21 个在整合时报告冲突。四个重叠测试文件未缺少能静态提取的原测试标题。架构改过的 77 个、UI 改过的 16 个 JS 测试文件均在集成执行日志中，含重叠。详见 `parents.json` 与 `merged-cases.json`。
- 复核期间并行提交 33864d35 仅变更项目指令和两份交接。用 `tested-files.sha256` 比对本轮 14 个非文档文件在快速档、集成档和保存前的内容。保留其他线程原交接。历史四份 D 报告共 29 条，含重复发现和覆盖建议。逐条对照源码和本轮通过日志见 `review-map.md`，其中 Swift 使用包括相关断言的套件通过记录。没有新评级。

## 独立场景

- 真实 Chromium 配合隔离服务和模拟模型。在 390 和 1360 像素宽度截获响应，让后发补充的 409 早于前一条的 413 返回。两次都只提交原问题，两段文字均可独立恢复，见 `browser-batch.log`。
- 双窗口使用真实本地接口，只控制请求和响应何时放行。先让服务器完成原问题，延迟首窗口收到回执，让补充得到 409。原轮次不变时只续发一次。第二窗口先完成新问题时，旧续发返回 CONTINUATION_CHANGED，恢复草稿后从服务端读回的用户消息只有原问题和新问题。最初夹具的原回复为 partial，未满足自动续发条件，见 `parent-incomplete.log`。将这个状态保留为第三个独立用例，确认不续发、可找回。三个场景均未出现页面脚本异常，见 `browser-parent.log`、`parent-changed.png`。
- `cold-result.json` 记录 12 个跨进程步骤，覆盖首次保存失败、重试、外部恢复和冷读。`process-boundary.log` 确认两个写进程竞争时返回 409，在暂存后中止写入进程，重试前主清单与前代均逐字节不变。仅在隔离目录模拟故障。旧版无绑定的前代首次轮换可能额外保留一份清单，供人工核对。
- 共享核心检查、离线重建 iPhone 场景、五语校验和未签名的 arm64 模拟器目标编译通过，见 `core-check.log`、`scene-offline.log`、`interface.log`、`ios-rebuild.log`。生成场景无差异。未覆盖真机辅助朗读、真实模型计费和整机断电。

## 两档回归和复现

目录均在 `.tmp/test-runs/`，各有 `summary.json`。修前失败的 12 个场景按文件和完整用例名匹配，两档均通过，见专项证据目录的 `red-green.json`。定向、快速和集成有重叠，数量分别报告。

| 范围 | JS 文件 | 生成器与依赖预检 | JS 回归 | 失败、取消、跳过 | 平台与浏览器 |
|---|---|---|---|---|---|
| 快速 run-cGKDO6 | 384/652 | 4 通过 | 3544 通过 | 0、0、0 | Swift 43 组、设置页通过，未选择 Android 和共享渲染 |
| 集成 run-lE5gHi | 652/652 | 6 通过 | 5730 通过 | 0、0、0 | 共享渲染、Android JVM、Lint、Debug、Release、Swift 编译及 43 组、设置页通过 |

首次集成 run-ClauzF 多项超时，JS 5345 通过、4 失败、40 取消，设置页未执行。中止耗时断言记录了 3232374 毫秒。保留 `integration-ClauzF.log` 和原摘要。重跑期间用 caffeinate 避免空闲睡眠，未更改超时、断言或选择范围。两档最终均无未执行的已选阶段。

在产品目录、已配置测试用 Chromium、JDK 21、Android SDK 和本机素材的 Mac 上运行以下命令。专项探针与清单在本机证据目录，业务回归用例随源码保存。

```sh
d=.tmp/mellow-merged-9d4442df-20261214
git diff --name-only 9d4442df 33864d35
python3 "$d/parents.py"
node "$d/cold-probe.mjs"
node "$d/process-boundary.mjs"
node "$d/chrome-batch.mjs"
node "$d/chrome-parent.mjs"
node scripts/build-interface-languages.js --check
npm run check:agent-core
npm_config_offline=true npm run build:ios-scene
xargs npm run test:plan -- --files < "$d/paths.txt"
xargs npm test -- --files < "$d/paths.txt"
caffeinate -i npm test -- --base 4ce01ce656b65f0ebedec9bf5f3bf52eb8853521
```
