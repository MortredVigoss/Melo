# 四档人物精修 · 2026-12-15

用户确认插画预览，授权应用到产品并普通推送。本批从 3f066bac 单独检出，保留其他线程的本地与未提交内容。仅改人物图层和资源，不接入预览页的模拟操作、轮播或试听。真实环境验证前不覆盖安装。

## 执行链路与边界

- 桌面从 src/shared/reasoningAppearance.js 的显式推理强度、当前连接和消息回执，经 chat/controller.js、viewThread.js 选择 tier 及 pose，app.js 在首页、会话和流式更新后调用 conversationPortrait.js 的 syncConversationPortrait。保留输入优先、输出首段及 30 秒阅读期限。低档无星，未知强度回中档，Ultra 使用独立定姿。首次加载、遮挡、切换消息、任务页、偏好减少动态、页面隐藏、纹理失败和设备无 WebGL 时须保留阅读及输入能力。
- 本地渲染复用 desktop-ui/opening/ 资源。分层中档待机来自 portrait、hair-left、hair-right，另外 11 张来自已确认的插画版。只使用本地绘图，不向远端传送图片、会话或指针信息。检查位图比例、底缘过渡、镜头、遮挡、旧画面异步覆盖及页面重绘期间的资源释放。UI 不改变模型调用、权限、密钥、配置和聊天持久化。
- iPhone 从 ContentView 对应状态到 RunProgress、WorkspaceOpening 的 ConversationPortrait 和 PortraitLayers，原生图层读共用 opening 资源。任务空间 warRoom.js 的 setOpen 经 taskSpaceOrbit.js 取中档侧脸，iOS 由 ios/scripts/build-scene.py 同步副本和清单。开场保持原版。Android 不共用这套人物层。
- 计划检查强度与姿势回退、输入复位、动画生命周期、窄窗、浏览器及 iOS 模拟器编译、选定文件与基于批次的集成回归。使用隔离配置和本地合成回执。不接触生产账号、真机、真实计费模型或覆盖安装，不能据此推断真机帧率和功耗。

## 已交付的实现

- 桌面按真实聊天状态驱动 portraitScene.js、portraitRenderer.js、portraitShaders.js。画布以透明背景叠加在原星空上。保留普通图层作加载与无 WebGL 2 时的回退。只有当前姿势加载纹理，换图复用槽位，过期的解码结果丢弃。首页目标不超过每秒 60 帧，会话为 30 帧，页面隐藏、任务空间打开和宽内容遮挡时暂停。系统或应用选择减少动作时保留静态画面。这些是调度上限，未测设备持续帧率或功耗。
- 11 张 WebP 共 6,094,074 字节。中档待机保留原发丝和正脸。金属亮带避开眉眼，轮廓粒子绑定实际透明通道。Ultra 不对剑身做形变补帧，三姿独立投影。卡片视图在任务空间仍使用独立的中档侧脸，画布和后备图均做边缘淡出。
- iPhone 首页读取活动连接和模型的默认档位，HomeView 监听模型目录和连接变更。会话仍跟随准备发送时的连接和执行回执。状态缺失回中档。PortraitComposition 管理构图、渐隐与饰品锚点，PortraitView 使用 Core Animation 统一变换，点光沿边缘分布。减少动态、离窗、切后台时停止动画。未引入新模型请求，未变更密钥、麦克风或启动页。

## 验证

- 本机原始记录均在隔离工作树的 `.tmp/portrait-hd-1215/`。用 `npm run build:native` 编译本地依赖，`python3 ios/scripts/build-scene.py` 同步任务空间，`npm run generate:module-map` 重建索引。定向 `node scripts/run-focused-tests.js desktop-ui/features/chat/{portraitScene,turnPresentation}.test.js src/shared/reasoningAppearance.test.js` 通过 17/17。包含 12 个姿势文件、过期解码回调、无强度回退、Ultra 方向和直线检查。同一高度上旧版方图的 0.55 至 0.61 中心区间已改为新版竖图的 0.5 ± 0.004，逐行采样从顶部 10% 到 27.5%，避开人物发顶。
- 本地回环 SSE 夹具 `node .tmp/portrait-hd-1215/final-qa.mjs` 与同一命令附 `--extra`，结果见 final/report.json、final-extra/report.json。10 项共 32 个画面通过，零页面异常或外部请求。覆盖首页、发出问题、首段回复、结束、输入复位、等待 30 秒、任务空间切换、静态偏好、无 WebGL 2 及宽内容遮挡。时间样本在 29.885 秒仍为侧脸，30.622 秒已复位。
- `xcodebuild -project ios/Melo.xcodeproj -scheme Melo -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath .tmp/portrait-hd-1215/ios-derived CODE_SIGNING_ALLOWED=NO ONLY_ACTIVE_ARCH=YES build` 通过。17 项包内人物资源与源资源字节一致。新建 iPhone 16、iOS 26.4.1 模拟器验证首次启动与中档首页，最终截图 ios-home.png。调整构图后输入框和发送键的纵向区间不变。没有对实体手机覆盖安装，未验证真机功耗、真机键盘或真实计费连接。
- 首次快速检查 run-BzJpSa 缺少 Java 环境，Android 阶段停止。指定现有 `JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home` 和 `ANDROID_HOME=/opt/homebrew/share/android-commandlinetools`。以本批 35 个文件依次执行 `npm run test:plan -- --files <文件列表>`、`npm test -- --files <文件列表>`、`npm test -- --base 3f066bac`。清单在 files，构建前指纹在 layout-sha.txt。

- 12 月 16 日收尾。快速验证 `.tmp/test-runs/run-sa1Uvj/summary.json` 九阶段通过，1,225 项 JS、43 组 Swift。首轮集成 run-XRqVBt 缺少 Git 忽略的桌宠和内置模型素材，3 项失败、1 项跳过。链接本机已校验的素材并设置 MELO_PET_ASSETS_DIR、MELO_EMBED_MODEL_DIR，素材测试 6/6 通过。再次验证 run-mXS6l9 遇到隔夜休眠及超时，没有用该次结果替代验收。用 `caffeinate -i npm test -- --base 3f066bac` 重跑，`.tmp/test-runs/run-7Evwh8/summary.json` 全部九阶段通过，5,788 项 JS、43 组 Swift，JS 无跳过、无失败、无隔离重试。Android JVM、Lint、Debug、Release 与设置浏览器验收均通过。构建后只补充文字记录并单独复核文档链接。未把 Git 忽略的依赖和测试文件纳入版本库，未运行 Git PP 或发布安装。
