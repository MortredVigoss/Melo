# Agent Evolution 旧工作树逐项核对

2026 年 12 月 28 日。旧检出位于产品仓库内的 `.tmp/agent-evolution-20261015/worktree`，HEAD 为 `99937f79`。核对目标为 `75cd95f5`。旧提交与后续同步修正 `c2b7f33` 均在主线祖先中。

旧目录有 36 个已跟踪修改、16 个未跟踪文件。以 `git hash-object` 只读计算每个文件，按 `git ls-tree -r 75cd95f5` 和 `git rev-list --objects 75cd95f5` 核对。8 份原字节仍在当前树，16 份在主线历史。其余 28 份逐项见下，含 22 个源码后缀文件、5 个文档及 1 份生成清单。内容不同既可能是功能遗漏，也可能反映后续变更。逐项按实际入口判断。

## 22 项源码后缀文件

| 旧文件 | 现有落点与处理 |
|---|---|
| desktop-ui/app.js | 现 app.js 接图片预览、原生保存和重绘前后草稿。features/chat/controller.js 的 syncComposerTextareaHeight 观察宽度并恢复滚动，viewComposer.js 放置图片工具。保留拆分后的入口 |
| desktop-ui/executionDetails.js | executionApiLine、renderExecutionSignal 和 renderReasoningRecords 展示请求模型、服务返回、用量、耗时与服务公开的推理摘要。当前版本还翻译缺失提示 |
| desktop-ui/executionPanel.css | API 详情和摘要记录样式仍在。warRoom.css 负责现任务空间布局，沿用当前主题 |
| desktop-ui/executionPanel.js | 当前由 traceExtra 和计算模块提供 API 信号、摘要和操作检查。沿用新面板，旧版固定位置不恢复 |
| desktop-ui/localSettings.js | saveImage、savePortableArchive 的超时仍为 300 秒，普通动作 15 秒。desktop-app/main.swift 保留保存面板 |
| desktop-ui/neuralGlass.css | 首页输入框和神经面板已改用统一样式变量。会话内图像选项由新工具菜单接手 |
| desktop-ui/styles.css | 表格、正文和预览组件仍在。图片缩放改为拖动和变换，正文与输入高度服从新排版 |
| desktop-ui/chatDensity.browser.test.js | 新测试保留草稿、换行、内部滚动、窄屏、工具位置和首页检查。桌面现为 15px 正文、两行至三行输入，旧四行与 14px 不再适用 |
| desktop-ui/imagePreview.browser.test.js | 同名浏览器测试验证原图下载字节、缩放、焦点恢复、取消、出错与重试，使用当前浏览器启动器 |
| desktop-ui/imagePreview.js | installImagePreview 仍在，另接 imageZoom.js 与 imageResource.js，保留新版本的失效恢复和错误处理 |
| ios/Melo.xcodeproj/project.pbxproj | 目标已登记 ImagePhotoSave、LocalFileAccess、LocalFileVerification、LocalFilesView、LocalPermissionsView。旧工程文件的对象编号和排序不回写 |
| ios/Melo/ContentView.swift | 首页和聊天输入均已适配后续两行至三行样式，保留当前字体和键盘行为 |
| ios/Melo/ImageViews.swift | ImageContextActions、ImagePhotoExport、ImagePhotoSaveStatus 仍共用保存记录。请求照片添加权限后保存原始数据，重复保存需确认 |
| ios/Melo/MeloApp.swift | 保留 -melo-verify-local-files 启动验证入口 |
| ios/Melo/PersonalWorkspace.swift | 导入文件入口仍打开 LocalFilesView |
| ios/Melo/SettingsView.swift | LocalPermissionsCard 仍可查看本机权限与目录授权 |
| ios/Melo/Scene/scene.css | 已由 SceneSource 和当前桌面样式生成，不覆盖生成结果 |
| ios/Melo/Scene/scene.js | 已由当前执行面板、摘要和场景源码打包，不替换为旧包 |
| ios/scripts/build-scene.py | 当前源清单含 executionMetadata 与 executionScene，另含新版共享依赖和主题 |
| ios/scripts/test.py | LocalFileAccessTests 与 ImagePhotoSaveTests 两组均已注册 |
| src/server.js | 本机只读共享模块路由仍提供 executionMetadata.js 和 executionScene.js |
| src/shared/executionScene.js | 收到 reasoning-summary 时限制公开内容，清洗 API 元数据并合并增量 usage，已有 executionTelemetry.test.js 覆盖片段、缺失和失败 |

## 其余 6 项

| 文件 | 核对结果 |
|---|---|
| MELO_OVERVIEW.md | 旧线程记录混有主线、手机、语言和英文介绍等多项历史状态。现入口与 docs/handoffs/overview-history-20261019.md 已分开，不用历史快照覆盖现状 |
| PROGRESS.md | 旧验收和发布边界保留在历史记录，未把当时的截图、安装或真实权限状态当作本次验收 |
| docs/agent-evolution-20261015.md | 旧稿停在 P0 第二次预审，现同名文档已记录 P0 至 P4 后续实现 |
| docs/agent-p0-sync-compatibility-plan-20261015.md | 同名主线文档已补记旧协议长人设往返、冲突处理和原生词条修正。保留后续结论 |
| docs/mobile-desktop-alignment.md | 现文档保留阅读密度、照片保存、目录授权和 API 回执的后续集成记录 |
| ios/Melo/Scene/desktop-manifest.json | 主线清单的 47 个输入按 SHA-256 重算均匹配。旧清单与旧场景不混用 |

## 结论与边界

此批旧工作树没有确认需回填的运行时行为。保留当前实现和旧改动备份，不重新引入过时的兼容方案、UI 或构建产物。本条结论覆盖源码、版本关系和生成清单的静态核对。未使用真实账号、运行设备安装或重做照片写入授权，未推送。
