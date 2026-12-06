# Melo UI 4.0 开场与聊天胸像

开场从黑底金字、环形扫描进入淡金发正脸胸像。高光沿 M 形胸针的上边缘移动，再淡入已经启动的工作区。聊天页沿用同一张透明胸像，从胸口下缘渐隐，双肩、上袖和头发两边有透明余量。两侧发束分别以 5.8 秒和 7.1 秒循环，头部与衣饰固定。冰蓝、火金和灰紫三颗无符号的粒子旋涡分别自转，间隔 120°，每 18 秒沿肩线绕行一圈。后半圈由人物透明轮廓遮挡，前半圈随深度放大。开场使用均匀黑底，高光仅沿发丝与肩部轮廓。两端共享 1632 × 1032 的胸像图层，iPhone 按人物在当前屏幕占用的物理像素解码，缓存有容量限制。

## 星空开场（2026-12-06）

选定 C 案。中文首屏「正在打开工作空间」从透明淡入，人物显现后显示 “Under the stars, I’m listening.”，再转入 “Welcome to Melo Harness”。共 13.5 秒，后台等待沿用原钢琴循环。开场文案和声音播放都在本机完成。

桌面从 `desktop-ui/openingHost.js` 创建本地 frame，iPhone 从 `WorkspaceOpening.makeUIView` 加载同一份 `desktop-ui/opening/index.html`。人物解码后 `player.js` 启动时间线，`scene.css` 控制字幕，`enableSound` 分别调度钢琴与旁白。宿主接收结束或跳过事件后移除覆盖层。核对范围包括语言切换、窄屏、慢加载、取消、静音与晚开声。账号、会话存储与模型调用不在开场链路中。

三句旁白从 0.45 秒、3.8 秒和 9 秒进入。中句使用原本地声线合成，离线转录核对通过。首尾两句与前版 PCM 采样相同，20 秒钢琴 MP3 字节相同。实测 393 像素手机布局和桌面自然结束均约 13.5 秒；真实 macOS WKWebView 发出了到达回执。桌面模拟后台载入到 21 秒时旁白各播一次，钢琴持续循环直到工作区就绪。实测记录在本工作树 `.tmp/opening-starlight/`。带声成片在本机 `Documents/New project/Melo UI 4.0 预览/开场英文语音/Melo-星空开场.mp4`。本轮未在实体 iPhone 覆盖安装。

按本批文件运行的快速档 `run-pKqo12` 通过 2,338 项 JS、43 组 Swift、共享场景预检与设置浏览器验收，JS 零跳过。

## 实现范围

- 桌面实际应用窗口通过 `desktop-ui/openingHost.js` 播放 `desktop-ui/opening/` 本地场景，普通浏览器入口直接进入工作区。开场支持跳过、减少动态效果、加载错误与超时退出。声音由用户开启。
- iPhone 通过 `ios/Melo/WorkspaceOpening.swift` 从应用包读取相同的图层。聊天页由两个 Core Animation 变换带动发丝，桌面用 CSS 变换。图层不参与点击。输入时人物亮度略降，发丝和星体继续活动。系统减少动态时发丝与星体静止。
- 桌面接入点为 `desktop-ui/features/chat/viewThread.js`、`desktop-ui/features/chat/chat.css` 与启动页。iPhone 接入点为 `MeloApp.swift` 和 `ContentView.swift`。桌面服务补齐资源 MIME，iPhone 项目生成器打包本地开场目录，版本为 0.7.24（58）。

## 验证入口

专用工作副本 `worktrees/opening-focused-20261204/.tmp/opening-qa/` 内的 `final-desktop.log` 涵盖自然结束、跳过、降动态、资源加载失败、聊天输入和紧凑窗口。`final-mac-window.png` 来自正式 Mac 可执行文件在独立资料目录中启动的窗口。`final-chat.xcresult` 记录 iPhone 模拟器的可编辑对话与真实键盘截图。18 秒聊天实录按页面的实际合成动画逐帧导出，见预览目录的 `Melo-4.0-Stardust.mp4`。`final-release.log` 与 `phone/signed-check.json` 记录实体设备 Release 包编译、签名及资源一致性。签名与钥匙串访问范围已和上次安装包比对。真机安装状态以总览交接为准。

## 胸针与立体星体

胸部装饰使用开放轮廓的暗金 M。三颗星共享一张 72 帧的透明深度投影序列，每帧呈现同一组三维粒子转动后的投影。图层只有独立光点，中心局部聚集，边缘稀疏，空隙保留透明。前后粒子大小、亮度和遮挡随深度变化，侧向光照保持稳定。桌面用遮罩切换帧，iPhone 通过 Core Animation 切换同一纹理的采样区域。减少动态效果时显示静态姿态。此轮构建、截图与装机证据保存在专项目录的 `v57/`。

在 58 版的 iPhone 竖屏开场，标题和胸像按内容排在同一列。人物图层放大约三分之一，透明余量延伸到屏幕外，两肩、发梢与 M 扣仍在画内。星体轨迹以屏宽为界。真机前后取景与验证见 `v58/`。

## 聊天状态动作

用户确认两段六秒动作。桌面由 `features/chat/controller.js` 接收发送与 SSE 事件，`receiveTurnPresentation` 更新本轮 phase，`renderRegularChatPage` 与渲染后的挂载逻辑根据当前聊天、工具与等待状态决定人物。iPhone 由 `ChatStore.send` 的 sendingChats、replyDrafts、运行记录和审批状态进入 `ContentView`，由 `ConversationPortrait` 在本地播放。当前聊天等模型时握拳托下巴，执行工具或其他会话运行时低头转向约 45°。完成、取消、离开页面、资产加载失败和减弱动态返回普通胸像。核对渲染重建、并发聊天归属、前后台、键盘、透明轮廓与星体遮挡。边界止于现有状态的只读投影，不增加服务端请求、变更权限或写入聊天资料。真实模型质量以及系统后台调度沿用原有实现。

两段动作均沿原关键姿态、抬手轨迹和发丝曲线按 48 帧/秒重新采样，每段 6 秒、288 帧。衣摆在胸下渐隐，透明 HEVC 使用预乘色，降低半透明发丝在原生合成时的彩边。iPhone 原生播放器使用 HEVC；桌面 WebKit 使用透明动态 WebP，其他桌面浏览器使用透明 VP9。只挂载当前动作，离开对话或启用减弱动态时释放。工作副本的 `.tmp/opening-qa/v59/` 保存帧率、聊天状态、原生合成和原位升级的验收记录。
