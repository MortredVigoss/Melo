# 人物回结配饰与斜穗刺绣

选用第二轮 A6 回结和 P2 斜穗剪羽。发卡固定在角色解剖学左侧，随转头缩短透视，握剑、思考姿势与各档眼神沿用原图。

## 执行链路与验收边界

桌面开场由 desktop-ui/openingHost.js 载入 opening/index.html，player.js 预载画面，figure.css 以 portrait.webp、两束头发和边光组成正脸。聊天的 conversationPortrait.js 中 conversationPose 与 syncConversationPortrait 依据该对话的输入、等待、阅读状态选择姿势，connectionAppearance 读取连接的推理强度。中档正脸共用开场图层；其他组合使用 pose-{tier}-{pose}.webp。iOS 在 WorkspaceOpening.swift 的 OpeningArtwork 与原生图层中读取同名资源，Xcode 以文件夹引用从 desktop-ui/opening 打包。此次只更新画面资源与 iOS 构建号。发布核对执行到正常界面、资产解码与安装前后持久数据，不改变状态机、网络接口、权限或密钥存储。真实模型回复能力不在这次人物换装验收范围内。

以 504dea7f 为开发基线。检查十二种定姿的发卡、肩扣及披肩，Ultra 剑、手部与外轮廓复用旧画面的像素。开场的遮挡、边光、星辰和发束动画继续复用原有图层。构建、视觉和设备证据保存在本次工作副本 .tmp/ribbon/。

## 画面核对

在浏览器中进入隔离的实际聊天页，逐档经历输入、工具运行、首段回复、阅读与再次输入，检查减少动态模式和星辰数量（0/3/3/3）。结果在 .tmp/ribbon/browser.log。逐像素回读 12 张 WebP，透明通道与基线一致。Ultra 三个定姿的剑区分别检查 5,447、7,198、9,805 个可见像素，色值差异均为零，详见 .tmp/ribbon/art-check.json。十二姿势对照图在本机「Melo UI 4.0 预览/人物识别设计-02/」。

快速档 run-coq4Su 通过 434 项 JS、全部 Swift 组。两种视口的开场也已实际解码，移动视口包含触屏媒体查询。iOS 0.7.24（65）已构建签名，安装包的 opening 文件夹与工作树逐文件相同。实体机安装前经无线获取两份完整容器，分别为 914 个文件，逐文件 SHA-256 一致；账号、连接及聊天核对仅在本机进行，不写出密钥明文。Mac 安装前备份含 33 段聊天、752 条消息、3 个模型连接和 20 张图片。
