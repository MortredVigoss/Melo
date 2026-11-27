# B 版玻璃微调与 iPhone 真机覆盖

基准 `3342903b`。用户要求移除桌面右侧与 iPhone 对应设置面上的银河，让卡片和弹窗略透，并在原 iPhone 上覆盖安装。

## 修改前的链路与范围

桌面由 `desktop-ui/index.html` 载入详情面样式以及独立星图模块。`galaxyBackdrop.js:installGalaxyBackdrop` 在空闲时生成 19,000 个采样点的位图，`galaxyBackdrop.css` 把它放到右侧工作面伪元素。停止在此入口加载与绘制，工作面继续从 `tokens.css` 读取烟色渐变，核对聊天输入、系统页和降低透明度模式。首页导航、粒子与神经网络有单独的场景入口。

iPhone 由 `ContentView.body → SettingsContent.body → SettingsSky.body` 绘制额外星带。`MeloForm / SmokeCardSurface / SmokeSheetSurface` 与桌面使用同一套渐变，经 `ios/scripts/sync-theme.py` 生成。删除独立星带并保留设置底色，仅调整普通模式的背景透明度，边界到最终卡面、表单文字和可点控件。未修改保存、鉴权或模型调用接口。

安装范围限原实体 iPhone。沿用原 Bundle ID、团队和钥匙串访问组；安装前两份独立完整容器、安装后未启动、首次启动后均回读，私有文件仅存在本机。Keychain 归 iOS 管理，不导出凭据；对比签名、连接配置和账号状态，单独记录验证边界。聚合回执存于 `.tmp/glass-clear-iphone-20261128/`。

## 安装前核实

普通模式中，卡片与弹窗三个渐变停靠点的不透明度各降低约 6 个百分点，导航、字体、选中态和辅助功能实色保持原值。电脑正式服务的首页 HTML、详情样式与材质表已逐字节回读匹配；隔离浏览器实际检查聊天输入、资料编辑与取消、普通及降低透明度两种状态。截图在 `.tmp/workspace-glass/screenshots/`。

原机为 0.7.22（54）。安装前两次独立容器扫描均为 672 个文件，路径、大小和 SHA-256 完全相同。新 Release 的签名权限与上一版发布包逐项相等。两版使用同一 App ID 作为默认钥匙串访问组，签名描述文件对该组授权相同，设备已登记。此处只检查签名权限和原有连接配置，不记录凭据明文。[Apple 钥匙串访问组](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps/)

本机重现回归时，JDK 21 位于 Homebrew 的 `openjdk@21/libexec/openjdk.jdk/Contents/Home`，SDK 位于 `/opt/homebrew/share/android-commandlinetools`。首次 shell 未找到 JDK；显式设置 `JAVA_HOME` 与 `ANDROID_HOME` 后重跑相同范围。

## 真机回执

iPhone 18 Pro Max 已由 0.7.22（54）原位更新至 0.7.23（55）并启动。安装后与首启后分别读取完整容器，核对 19 段对话、217 条消息、6 个 Agent、27 张原图和原连接配置。 安装后 672 份文件、首启后 672 份文件均已分类核对。聊天内容、模型连接偏好和原图已逐项比对。诊断日志记录启动；没有向模型服务发送测试消息。

快速档 `run-zTRD37` 通过 2,386 项 JS；Swift 回归、Android 和设置浏览器通过。iPhone 模拟器测试覆盖资料编辑与取消、模型连接弹窗、嵌套文件页与返回。 回执位于本专项目录的 `release-verification.json`、`signature-and-backup.json`、`after-install-comparison.json`、`after-launch-comparison.json` 和 `quick-summary.json`。桌面端仅更新 UI 资源，正式服务回读新资源通过。
