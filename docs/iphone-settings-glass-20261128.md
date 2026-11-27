# iPhone 设置与浮层的烟色玻璃

基准 `1eb50b29`。用户已选 B 版，iPhone 设置与 Melo 自有弹窗沿用桌面烟色玻璃。

## 实施边界

- 系统入口经 `ContentView.body → SettingsContent.body → LocalProfileSettings / EditableSection`，只读资料和原有编辑、保存、取消入口继续使用。资料写入 UserDefaults，连接配置仍由 LLMConnectionsView 和原 Keychain 存储处理。调整 SwiftUI 布局、背景与控件材质，不改变草稿、保存失败或审批处理。
- 模型连接、诊断、权限与文件、项目 / 知识 / Agent 编辑、团队、图片工具等 Melo 自有 sheet 从各自的 NavigationStack 和原生 Form/List 接入共同的展示外观。系统确认、相机、系统分享、文稿选择及 Safari 的内容由 iOS 管理。
- 以 `desktop-ui/tokens.css` 的 B 版色阶及其“降低透明度”分支作为两端来源，经 `ios/scripts/sync-theme.py` 生成 SwiftUI 颜色和渐变。星空只用于设置阅读背景，浮层使用一次系统材质，不按卡片启动实时渲染。
- 验证到编译、公共资源核对、模拟器页面与点按、返回及降低透明度模式。保留键盘、系统手势和 VoiceOver 标签。模型响应、备份、实体设备安装与数据迁移没有相应变更。

## 实现与验收

`MeloSheetStack` 统一呈现 17 个原生导航容器，覆盖两层文件管理、模型连接、角色与项目编辑等。设置卡片使用共享渐变与细亮边，MeloForm 保留系统的键盘、表单和选择行为。连接切换保留原生分段控件，并使用 B 版选中材质的不透明色；辅助功能字号使用原生菜单。使用系统“降低透明度”时，卡片和浮层改为桌面提供的实色渐变。

iPhone 17 / iOS 27 的隔离模拟器使用专用资料。UI 测试从系统页进入，检查头像昵称的编辑和取消、打开模型配置、权限页内再打开文件弹窗、两次返回。连接测试使用虚构密钥和无效测试地址，经过保存、重新启动与再次编辑。界面测试和编译、回归日志保存在本地 `.tmp/iphone-smoke-b-20261128/`。

快速档 `run-rtQEKQ` 通过 2,485 项 JS、42 组 Swift、Android 与渲染资源校验。iPhone 17 模拟器普通和降低透明度均通过设置与嵌套 sheet 交互，普通模式还验证输入虚构密钥、保存、重开和再次编辑时的键盘操作。 设置页和两个弹窗各有两种模式实屏，收在上述目录的 `standard-*.png` 与 `accessible-*.png`。系统偏好回读为 `standard-state.log` / `accessible-state.log`，XCTest 原始结果为 `standard.xcresult` / `accessible.xcresult`，快速回归摘要为 `verified-summary.json`。本次交付为本地源码与模拟器验收。
