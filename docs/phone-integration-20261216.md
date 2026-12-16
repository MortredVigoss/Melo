# 2026 年 12 月 16 日 Android PR #17 至 #20 整合记录

四个 PR 依次为 [#17](https://github.com/MortredVigoss/Melo/pull/17) e341e5dc、[#18](https://github.com/MortredVigoss/Melo/pull/18) 061d75a0、[#19](https://github.com/MortredVigoss/Melo/pull/19) 7f07321b、[#20](https://github.com/MortredVigoss/Melo/pull/20) 8bd63c09。共同起点 dc62a7f1 比整合时的 master 落后 52 笔提交。基于 2527119e 在独立工作树整合，保留原始提交和主工作区的未提交改动。先核实各层审批和检查，再从 #20 开始逐层合并。

## 取舍与改动

- 原始 PR 基于 dc62a7f1。按 GitHub 实际差异与评审复核，首个分支与主线有 11 个冲突路径，累计到第 4 个为 13 个。保留现有主线对联网拒绝、设备权限、动作授权、终态交付和中断重试的约束，保留原有跨端回归检查。重建共享内核与 iOS 对应资源。
- 合入稳定的提示缓存前缀、按需的动态上下文、紧凑的手机与工具说明。明确的用户拒绝在执行前仍然生效。允许短批次串行执行，单步失败、跨应用、窗口或目标不确定即停批。已核验的原生屏幕和播放结果可直接结束，任意成功的前置步骤不能代替最终操作。恢复提示在上限前给出，不重置原有次数或总预算。
- ChatEngine 和独立 DeviceAgent 通过同一 SharedChatAgent 驱动。独立入口不再按最近活动静默附带其他会话。统一的工作流目录、参数、身份与版本核对支持 run_workflow 和原有按 ID 调用。仅显式选择的现有脚本可零模型调用重放。移除旧相似任务规划器，复用运行中真实校验的步骤在本地提取模板，禁止自动向外部模型发送原始输入。跨版本须重新验证。回放失配、拒绝或已部分执行时不得无条件从头再做。
- 浏览器意图限制来源与目标地址，先检查本轮允许的 URL 再派发。焦点连续输入必须核对操作前的应用、窗口与节点。保留用户手动确认、敏感屏幕保护与截图许可。逐条压缩各协议工具结果，保留 ID 关联。系统 Intent 派发后只重读因窗口切换尚未就绪的观察，不重发动作。
- 旧 Android 测试适配新的工具和核验回包，补齐缺失的证据类型与真实步骤引用。保留主线对禁网、未完成、恢复、撤权、未授权执行次数和重复效果的验证。脚本测试从旧的文本自动重放改为显式选择和模型按名调用，分别核对实际模型请求数与脚本身份。

## 验证记录

工作树入口为产品主线的独立检出。下列日志归档于本机 .tmp/merge-phone-prs-20261216 目录。原始 PR 检查曾在 Android 16、iOS 禁网断言与模块地图预检失败，四个 PR 的变更要求与 GitHub 回执见主检出 .tmp/mellow-pr-17-20-20261216。

- 合并前检查 stack.paths、stack.stat、scope.log 及针对额外入口的分组记录。git merge --no-commit --no-ff 后逐项保留主线安全条件，核实共享工具清单、手机控制、生图和文件核验行为，未放松主线原有封锁和截止条件。loop-plan.md、workflow-plan.md、device-plan.md 记录具体范围。
- 真实失败包括权限被当作工具目录、未核实的前置步骤充当成功、跨连接传递历史、旧界面目标误用与工作流版本变化。新增端到端场景以真实用户原文限制工具可用范围，拒绝跨应用输入、撤权后的实际派发和有副作用后的自动重试。对显式来源的浏览器地址进行本地校验，不宣称防止任意远端重定向。
- 共享测试覆盖授权、续问、搜索、证据和工作流。core3.log 的 889 项通过。Android 检索专项 research3.xml 的 8 项通过。新流程中无关问候不会携带过去的工具回执。明确追问仍能找到事件，不重复执行。测试保留正反两组断言。
- Android 16 API 36 独立模拟器按 npm run test:android:connected 验证。首轮 32 项失败，主要为输入合同、完成类型、权限和真实设备窗口问题。第二轮余 1 项为上述无关问候冲突。最终 emulator-3/connected.log 和 result.xml 对应 208 个场景，197 个执行通过，0 失败。opt-in.txt 单列 11 项必须额外授权或设置的 Shizuku、真实提供商、实体机或计时探针，不算作通过。emulator-3/compare.log 对应 npm run eval:tasks -- --compare，11 个固定任务在 Node 与 Android JavaScriptSandbox 一致。
- 隔离验收不会证明真实提供商命中缓存、实机长期表现或费用变化。未向真实模型发出请求，未安装正式应用、未使用真实用户数据。
- 按 paths.txt 的 85 个路径执行 npm run test:plan -- --files 和 npm test -- --files。日常回归 run-RpQ5JF 通过，覆盖 659 个 JS 文件的 5,933 项测试、43 组 Swift 测试、Android JVM、Lint、Debug 和 Release 构建及设置页浏览器验收。单独强制重跑 Android JVM 时通过 408 项。
- npm test -- --base 2527119ebaaf5ba8056ce3837fb95d168ab75ca2 的集成回归 run-yQyTDi 按相同范围通过，5,933 项 JS 全部通过，无跳过、失败或隔离重试。43 组 Swift、Android 编译及检查、设置浏览器验收均通过。源码摘要前后一致。两档摘要分别为 quick.json 和 integration.json。
- 使用 scripts/ci-audit-inventory.mjs 的 checkAudit 对比 2527119e 和第 19 号 PR 的 7f07321b。932 个文件在 H1 到 H20 均无新增命中，结果见 inventory.log 与 inventory19.log。远端审批和合并状态以文首对应的 GitHub 记录为准。

## #19 的 Linux 浏览器回归

- #20 在 39394f11 上通过 GitHub 三组检查，批准后合并为 1b840c97。#19 的 [Linux 浏览器验收](https://github.com/MortredVigoss/Melo/actions/runs/49687859801/job/153053904189) 在相同文件树上暴露一个重绘问题。任务区域详情收到同一任务的更新时，用浏览器序列化后的 HTML 与原始模板比较。空属性的表示不同，使返回按钮被重新创建，焦点丢失，滚动定位有时失败。
- desktop-ui/warRoom.js 现在用原始内容判断是否需要重建标题控件。desktop-ui/desktopReachability.browser.test.js 在返回按钮获得焦点后主动派发一次更新，验证新备注可见、原控件仍在文档中且保留焦点。原有滚动、命中测试和实际点击仍执行。修复前 red-back.log 失败，修复后 green-back.log、green-updated.log 通过。任务空间与布局相关 26 项见 board.log。
- 首次预检 run-xLsemc 检出 iOS 渲染资源需同步。运行 npm run build:ios-scene 后重建 ios/Melo/Scene/scene.js 和 desktop-manifest.json。按 extra-ui.paths 的 7 个路径执行 test:plan 与日常回归 run-ESQwjt，927 项 JS 全部通过。以 2527119e 为基线重跑 89 个文件的集成回归 run-wQcJOE，5,933 项 JS、43 组 Swift、Android JVM、Lint、两种构建和浏览器验收均通过。源码摘要前后一致，未发生重试。见 ui-quick.json、ui-integration.json 和 ui-inventory.log。
