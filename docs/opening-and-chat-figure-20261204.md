# Melo UI 4.0 开场与聊天胸像

开场从黑底金字、环形扫描进入淡金发正脸胸像。高光沿肩扣向外延伸，再淡入已经启动的工作区。聊天页沿用同一张透明胸像，从胸口下缘渐隐，双肩、上袖和头发两边有透明余量。两侧发束分别以 5.8 秒和 7.1 秒循环，头部与衣饰固定。冰蓝、火金和灰紫三颗无符号的粒子旋涡分别自转，间隔 120°，每 18 秒沿肩线绕行一圈。后半圈由人物透明轮廓遮挡，前半圈随深度放大。开场使用均匀黑底，高光仅沿发丝与肩部轮廓。两端共享 1632 × 1032 的胸像图层，iPhone 按人物在当前屏幕占用的物理像素解码，缓存有容量限制。

## 实现范围

- 桌面实际应用窗口通过 `desktop-ui/openingHost.js` 播放 `desktop-ui/opening/` 本地场景，普通浏览器入口直接进入工作区。开场支持跳过、减少动态效果、加载错误与超时退出。声音由用户开启。
- iPhone 通过 `ios/Melo/WorkspaceOpening.swift` 从应用包读取相同的图层。聊天页由两个 Core Animation 变换带动发丝，桌面用 CSS 变换。图层不参与点击。输入时人物亮度略降，发丝和星体继续活动。系统减少动态时发丝与星体静止。
- 桌面接入点为 `desktop-ui/features/chat/viewThread.js`、`desktop-ui/features/chat/chat.css` 与启动页。iPhone 接入点为 `MeloApp.swift` 和 `ContentView.swift`。桌面服务补齐资源 MIME，iPhone 项目生成器打包本地开场目录，版本为 0.7.24（56）。

## 验证入口

专用工作副本 `worktrees/opening-focused-20261204/.tmp/opening-qa/` 内的 `final-desktop.log` 涵盖自然结束、跳过、降动态、资源加载失败、聊天输入和紧凑窗口。`final-mac-window.png` 来自正式 Mac 可执行文件在独立资料目录中启动的窗口。`final-chat.xcresult` 记录 iPhone 模拟器的可编辑对话与真实键盘截图。18 秒聊天实录按页面的实际合成动画逐帧导出，见预览目录的 `Melo-4.0-Stardust.mp4`。`final-release.log` 与 `phone/signed-check.json` 记录实体设备 Release 包编译、签名及资源一致性。签名与钥匙串访问范围已和上次安装包比对。真机安装状态以总览交接为准。
