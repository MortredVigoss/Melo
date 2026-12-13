# Melo 双端 UI 更新核查

用户于 2026-12-13 指定 Git PP 和双端保留数据覆盖。以远端 master 4ce01ce6 为基线，交付 UI 至 216d0ecb 及 iPhone 70 的版号。与其他线程涉及状态恢复和工具权限的两笔本机提交分开发布，试合并已撤回，保留本机工作区和未提交记录。

桌面和 iPhone 原生聊天的执行状态默认折叠为单行，展开详情后点具体文件才显示带边框的代码差异。输入框容纳两至三行，长文在框内滚动。界面变更与验收依据见 [手机](ui-phone-compact-20261213.md)、[桌面](ui-compact-20261213.md)、[层级](ui-plain-20261213.md) 和 [几何](ui-geometry-20261213.md)。

发布使用 Git PP 评审固定提交，独立执行桌面发布验证与签名、iPhone 原位安装和回读。工具、认证、额度、模型和同步契约保持原有配置。备份置于本机私有目录，校验签名权限和持久文件，不导出钥匙串密钥。证据目录为本分支 `.tmp/ui-dual-1213/`，其中 `mac/`、`phone/` 各存一端的核验摘要。应用运行日志、系统缓存与用户记录分开核查。

## 安装前

- iPhone 工程仅递增构建号，快速档 `run-ALBMlE` 通过。两次独立读取的完整容器共 1,074 项，逐项摘要一致。旧版签名权限与留存的基线一致。
- Mac 原应用与工作区保存在项目外。工作区 7,574 项文件摘要一致。安装前再次检查有无数据变化。
- Git PP、发布验证与实际设备回读单列，以各阶段的完成记录为准。

- 集成档 run-0Acs1W 在备份继承的私有权限下创建的测试文件缺少两项执行位，导致开发工具的权限保留断言失败。使用系统原有 umask 022 对同一组 5 项测试复核全部通过。后续全量重跑，保留原断言。

## 评审与修正

首个候选 `8f0bdf51` 未发布。集成档 `run-NKsxdJ` 通过 5,374 项 JS、43 组 Swift、Android 和设置页交互检查。原版桌面发布验证在独立安装目录通过，另从该提交打包，空白目录启动核对五个主入口和输入框。iPhone 70 原候选仅构建和验签。Git PP 对 4ce01ce6 至 8f0bdf51 的推送前评审为 C，远端回读仍为 4ce01ce6。保留两端原安装。原候选的安装包和回执不能作为修正版的安装凭据。

1. 在开发任务中，先展开预览及原文，再切换任务或更换候选提交。旧版复现了同一个展开区域显示上一份补丁的情况。新实现按任务、修订号和提交重新创建补丁区域，操作前再次核对目标。同版本刷新保留当前阅读状态。桌面复现与修正证据为 `patch-before.log` 和 `patch-after.log`。
2. 图片选项的显示和草稿分开维护。Esc 或收起工具菜单隐藏图片参数，保留数量、裁切、遮罩与参考图角色。重开后能操作听写语言等其他工具。无效值会在发送时重新展开并定位。清空、发送和切换对话沿用对应的草稿边界。
3. 手机按当前运行的对话读取后台保护状态。系统未授予后台时间时，在折叠行下面保留前台运行提示。阅读任一执行详情时暂停自动跟随，关闭后依照原有滚动意图决定是否跟随。新一轮发送重置跟随。
4. 手机按完整文件路径匹配，忽略显式的当前目录前缀。缺少工作区根目录时不猜测绝对路径与相对路径的对应关系。无法确认归属的补丁可单独查看。依据变更块行数识别文件头，保留以连续加减号开头的代码行着色。

桌面 10 项专项测试通过，Swift 执行进度和后台保护 2 组通过，iPhone 模拟器编译通过。详见 `fix-desktop2.log`、`fix-ios.log` 和 `fix-ios-build.log`。不触发真实模型和真实审批，不读取钥匙串内容。后续推送要重新获得 Git PP 指令，安装前再次核验数据。

临时 iPhone 17e 模拟器的 testCompactExecutionDisclosures 和 testCompactExecutionLargeText 通过，覆盖折叠和两步展开、复制按钮、两至三行输入及大字体。证据为 `check-ui2.xcresult`。没有在物理设备上安装。

修正版快速档 `run-XnNyuN` 通过 977 项 JS、43 组 Swift 及设置页交互检查。全量集成记录见 `run-mcWPBY`，不沿用首个候选的集成结果。

## 第二轮推送前评审与本地修复

第二个候选 `172c5c0b` 已通过集成 `run-mcWPBY`（5,376 项 JS、43 组 Swift、Android 和浏览器）及隔离目录内的 Mac 发布验证。用户授权的第二次 Git PP 评级仍为 C。已停止推送与实际覆盖，取消该版 iPhone 签名，不复用旧构建的结果。核对依据为 `pre-review2.txt`。原数据未迁移。

- 开发任务从执行中转入待确认时，精简结果只负责更新进度。进入待确认会获取完整详情，版本变化重置已读状态。用户展开本版补丁后才可确认。缺少变更、加载中、加载失败、点击未读内容或切换任务时均不提交确认。浏览器测试用精简响应模拟状态交接，并检查确认请求次数，见 `approval3.log`。
- 图片选项随对话保留，首页待发草稿单独保存。隐藏面板不改变草稿归属。预制任务只用明确传入的图片参数。失败时尝试退回原对话，不覆盖用户已新建的草稿。数量和裁切边界按实际值验证。以模拟发送检查搜索切换、新建对话、新建首页与预制任务，原对话的 8 张和核对选项不会传给目标对话。见 `images3.log`、`owner3.log` 和 `desktop-ui/features/chat/controller.test.js`。
- 已记录的代码变更按每页 160 行展示，补齐原来只看首尾遗漏的部分。450 行回执逐页核对，见 `receipts3.log`。iPhone 依据成对路径判断 Git 补丁的目录前缀，避免把真实的 b/ 目录映射到根目录，见 `paths3.log`。
- 临时 iPhone 17e 模拟器的两级展开及大字体检查通过，见 `check-ui3.xcresult`。随后快速检查 `run-nETDiP` 发现三条提示缺少五语词条，已补齐并更新 iPhone 共享语言文件。语言与聊天交互 37 项测试通过，见 `strings3.log`。没有运行真实模型或批准真实任务。

桌面短窗口模拟验证见 `paging3.log` 和 `paging-check/middle-450.png`。实际点击三页分别显示 160、160、130 行，前后翻页和折叠重开通过。iPhone 模拟器截图在 `phone-check3/`。本次快速档 `run-FwFEVl` 通过 1,020 项 JS、28 组 Swift、Android 与浏览器检查。

以远端 master 的 `4ce01ce6` 为基线，集成档 `run-TjF8bE` 通过 5,380 项 JS、43 组 Swift、Android 与浏览器检查。本轮只完成本地修复和验证。第二次评审拦截之后没有自动重试，Mac 与 iPhone 均未覆盖。

## 复查 e39d2d54 的交互边界

本轮按用户的修复指令检查第二次评审后仍可能出现的状态错配。以 `architecture/modules.json` 和 `npm run scope` 为入口，先沿调用链检查，再用模拟回执、模拟聊天和真实浏览器交互验证。证据继续放在本分支 `.tmp/ui-dual-1213/`。
1. `desktop-ui/app.js` 的开发面板入口 → `desktop-ui/features/development/panel.js:renderDevelopmentPanel` → `desktop-ui/neuralDom.js:updateNeuralWorkspace` 保留或替换节点 → `panel.js:patchFor`、toggle 监听与 `canConfirm` → `handleDevelopment` → `src/http/developmentRoutes.js` → `src/development/service.js:details/approve`。检查离开再回来、折叠事件尚未派发、并发刷新、任务切换及提交失败时的可见证据、确认次数和按钮状态。前端共享状态为 detail、inspected、loading、busy、evidenceGeneration。异常由刷新及动作捕获并提示。服务端仍在锁内检查 awaiting_review、提交号与 evidenceCurrent，成功才由 store 保存。只在模拟接口记录调用，不审批真实任务。
2. `app.js` 的搜索跳转、任务运行和聊天表单 → `desktop-ui/features/chat/controller.js:handleSendMessage/retryMissingImages` → `desktop-ui/imageControls.js:selectImageDraft/validateImageDraft/imageTaskForSend/restoreImageTask` → `desktop-ui/features/chat/api.js:streamApi` 的 done、error 或中断 → `controller.js` 的完成、异常和 finally → `viewComposer.js:renderComposerCard`。核对显式任务与手动草稿的文字、附件、图片参数及重试身份。检查收到完成回执后刷新抛错、输入过程中补图、失败恢复与取消。状态只在本窗口和模拟页面内，发送上限、历史写入和额度按原服务契约处理。
3. 审计止于已有服务接口和界面回显。这轮不变更手机原生界面、协议、推理、同步或后端权限。审批、真实模型和网络费用不用于验证。没有新的推送或安装指令，不访问真实账号、密钥或设备容器。

### 确认与草稿修复

- 高优先级。开发面板移除再进入后，旧候选的已读标记能留在内存里。现在同时检查当前展开节点、候选版本、预览内容和按钮归属，关闭与延迟 toggle 之间也不能确认。提交失败会作废旧确认，重新读取详情，失败则保留错误。重按按钮最多发一次确认。
- 高优先级。聊天发送先等待命令解析，连续两次提交可能越过第一次发送检查。解析返回时再次检查发送状态和内容。收到完成回执后刷新失败只提示用户刷新，保留下一条草稿，不恢复已完成的图片请求。
- 中优先级。继续图片任务与自动补发使用独立输入，避免执行编辑框内的斜杠命令或清空未发送的附件、裁切、遮罩及数量。团队入口仍使用编辑框正文。补发失败时，未送达的补充文字追加回当前输入。
- 复现证据为 `red4.log` 和 `edge4-extra.log`。修复后 `edge4-final.log` 五项通过。可在独立测试工作区运行 `node --test desktop-ui/developmentPatch.browser.test.js desktop-ui/features/chat/controller.test.js` 复核。未触发真实任务、付费出图、真实合并或设备读写。

快速档 run-jxtAsb（1,024 项 JS 通过，0 项跳过，28 组 Swift 通过） 和集成档 run-6ot1Xp（5,384 项 JS 通过，0 项跳过，43 组 Swift 通过），两档均无失败，Android 和浏览器检查通过。集成以远端基线 `4ce01ce6` 为起点。iPhone 共享语言资源已重新生成和校验，未变更原生聊天逻辑。本次修复没有运行 Git PP 或安装验证。
