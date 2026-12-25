# Melo Android

原生 Kotlin + Jetpack Compose 客户端；代码位于独立的 `android/` 工程。以现有 iOS 的手机使用流程、共享 scene 和 mobile-sync 协议为基线。

## 环境与构建

已验证：JDK 21、Gradle 9.6.0、AGP 9.4.1、Kotlin / Compose Compiler 2.4.21、KSP 2.3.12、Compose BOM 2026.09.00、Room 2.8.5、Lifecycle 2.11.0、Activity 1.13.0、WebKit 1.17.1、Coroutines / Serialization 1.11.0、OkHttp 5.5.0。所有版本固定，无动态版本或 preview 依赖。

`compileSdk 37`，`targetSdk 36`（Android 16），`minSdk 28`。SDK Manager 中安装 `platforms;android-37.0`、`build-tools;36.0.0` 和 `platform-tools`。设置 `ANDROID_HOME`，或用 Android Studio 打开本目录并配置 SDK。Gradle Wrapper 校验下载 SHA-256。Mac 上用 Homebrew（`brew install openjdk@21 android-commandlinetools`，再 `sdkmanager` 装上述包）时还要 `export JAVA_HOME=/opt/homebrew/opt/openjdk@21`，否则 `gradlew`、`apksigner` 和 npm 的 Android gate 都找不到 Java；模拟器验证另装 `emulator` 与 `system-images;android-36;google_apis;arm64-v8a`。

```bash
# 在仓库根目录运行；Android 构建本身不依赖 npm install
npm run build:android
npm run check:android
# 已连接 Android 16 Emulator 后：
npm run test:android:connected
# 只跑标了 @CoreFlow 的核心流程
node scripts/android.mjs core

# 或直接运行
cd android
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

`test:android:connected` 会启动隔离的本地 Node mobile-sync Fixture，通过临时 ADB reverse 供 Emulator 访问，完成后关闭服务和 port mapping；不使用真实模型或现有用户数据。直接运行 Gradle 的 connected task 时，未提供该服务的 integration test 会标记 skipped。Node golden normalization Fixture 可用 `node android/scripts/generate-portable-fixtures.mjs` 从现有协议实现重新生成。

### 核心流程与每晚全量

模拟器用例分两档，都只连本机的模拟模型、模拟搜索和隔离的 Node 同步服务，不用真实账号或 Key。

| 档 | 什么时候跑 | 内容 |
| --- | --- | --- |
| 核心流程 | 每个影响 Android 的 PR 和推送 | 标了 `@CoreFlow` 的用例，与编译检查在两台机器上同时跑 |
| 全量 | 每晚一次；也可在 Actions → Android → Run workflow 选 `full` | 全部模拟器用例，含核心流程 |

- 把一条流程列为核心：在 `@Test` 旁加 `@CoreFlow`。一条核心流程被跳过或没跑到，两档都按失败处理；一个标记都没有时也算失败。
- 失败时看任务日志末尾、PR 上的错误标注或运行页的 Summary，三处都写明用例名、错误和测试代码行号。测试中途崩溃或卡住时，还会写明当时在跑哪一条、哪些没跑到；崩溃日志只在任务日志里。
- 失败不自动重跑。每晚全量失败时，master 最新提交显示红叉，用例名在该次运行的 Summary 里。

WSL 默认 checkout：`/home/zhouy/workplace/Melo`。本机共用 SDK：`/home/zhouy/workplace/.android-sdk`，npm runner 会在没有显式 SDK 设置时识别它。新机器可以使用任何 SDK 位置。

Debug APK：`app/build/outputs/apk/debug/app-debug.apk`；安装命令 `adb install -r <apk>`。Debug 使用 Android 开发签名。Release 经 R8 和 resource shrinking 构建为 `app/build/outputs/apk/release/app-release-unsigned.apk`，需要发行方自己的签名后才能发布；仓库不保存 signing key。

```bash
python3 android/scripts/verify-apk.py android/app/build/outputs/apk/debug/app-debug.apk --sdk "$ANDROID_HOME"
```

检查 APK signature、16 KiB ZIP alignment 和每个原生库的 ELF LOAD alignment。共享 scene 和 schema 在构建时从现有 iOS / shared 目录直接复制，不改写上游 renderer。

## 使用流程

1. 「系统 → 添加模型连接」：填写完整 Endpoint、Model 和 API credential。支持 Chat Completions、Responses 和 Anthropic Messages。协议选择不会推断或修改 Endpoint，例如 Responses 需要填写 `https://api.openai.com/v1/responses`。
2. 创建对话，可绑定 Agent、项目和该对话使用的连接。支持多轮 Streaming、取消、失败重试、图片输入、系统语音输入、系统 TTS 和回复分享。
3. 「项目与知识」保存项目指令、文字知识和显式记忆；「任务空间」查看真实请求状态与共享 execution scene。桌面任务可以创建接力请求，同步成功也不会被显示成“已执行”。

## Chat Search / Phone Use（0.7.1）

普通 Chat 的公开查询（例如“Surry Hills 现在营业的餐厅”）先由本机 Shared JS Core 选择已验证的 Hosted Search 或已配置 HTTP Search Backend，不自动占用屏幕。明确说“去小红书搜索这家店”或“用 Google Maps 搜索”才 invoke phone_use，再回当前 Chat。每 Chat 的「对话设置 → 允许调用手机」仍可关闭能力。

0.7.1：显式“再试一次 / 继续”会继承最近具体用户任务，重新检查本轮配置与权限；后续“不联网 / 不操作手机”等限制保留，换题或取消不恢复旧任务。

`推荐 brunch 并导航 → Search → 按需读取来源 → Phone Use`；只有本轮实际返回来源后才能继续导航。关于上次执行的提问读取已存记录，不重新触发手机操作。缺少 Search Backend 时明确说明；真实检索仍需在「系统 → Web Search」配置或验证能力。

Chat 答案前默认折叠执行卡，展开显示实际 Tool、来源、耗时和停止原因；来源摘要与网页读取分别记录，重启后保留。公开 Reasoning Summary 仅在服务真实返回时显示。旧记录没有明细就标明未知。回复支持标题、列表、粗体、代码、安全链接和可横向滚动表格，共用仓库 Markdown 解析。

设备任务卡片与停止按钮留在 Chat；历史图标可管理操作 Cache。使用该轮捕获的模型、Agent 和项目，一次只允许一个设备任务，其他 Chat 可独立问答。停止 Chat 会取消其子任务；失败 / 取消 / 需用户时不会自动续跑。research 强制实时 Probe，不复用旧查询事实；action 可复用已验证 Cache 步骤。查询成功后尝试返回所属 Chat。

普通问答沿用 Streaming；Search / Phone Use 采用非 Streaming Tool Calling。三种现有模型协议均有本地 HTTP Fixtures，不需要 AutoInput。模型说已搜索或已操作不算成功：Core 要求成功工具回执；重复目标 / call ID、持续失败或无进展会停止。

完成必须调用 `finish`，声明 achieved / blocked / needs_user；achieved 要求最近 screen_id 和明确的 App / 精确页面文字，执行器重新观察后校验。它验证可见事实，不保证付款到账等不可见业务效果。模型只返回结束文字时不会自动标记完成；历史 completed 记录保留原语义。

同一窗口中其他节点更新不会阻止已重新校验的 Node 操作；目标本身、窗口、尺寸或有效期改变仍拒绝。坐标点击需在目标 App 的 Melo 悬浮按钮确认，明确的发送 / 删除 / 付款等节点也要求本步确认；确认后再次校验屏幕。此风险分类不覆盖所有自绘或未知按钮语义。随时可点击「停止 Melo」。

设备记录只包含目标、模型连接名称、关联会话和步骤摘要 / call ID / 耗时 / 错误码；不保存或同步屏幕、UI tree、设备输入参数和凭证。Chat 通用执行卡另在本机保存脱敏、有界的 Tool 输入/结果与来源摘要，不进入 portable Sync。长任务按完整 Tool Call / Result 对裁剪，保留最近观察、当前搜索结果与截图；超过字符预算明确停止。

首次在「系统 → 手机控制设置与诊断」打开 Android 辅助功能设置，在已安装服务中启用「Melo 手机助手」，返回普通 Chat 发送自然语言目标即可。例如：`打开设置，搜索蓝牙，停在搜索结果页面`。诊断页仍保留独立手动执行与 Display 设置。若系统提示 App 的设置受限制，请按系统提示在该 App 的信息页面允许相应设置；App 不会自行启用辅助功能。

独立助手页使用全局模型，Chat 内使用该对话选择；模型需支持 Tool Calling，开启截图时还需支持图片输入。Chat Completions、Responses、Anthropic 均使用各自原生 Tool Call / Result 格式；每轮使用非 Streaming 请求，一次只执行一个操作。`android_device` 提供 observe、list_apps、open_app、tap、type_text、swipe、back、home、wait、finish，屏幕操作后回传新画面。模型根据实际观察选择下一步，不录制固定脚本。

0.5.1 App Discovery（已同证书覆盖 Fold6）：已知准确 App 名称 / 包名时优先直接 `open_app`，名称由 Android Adapter 在本机解析，打开后已带新画面；只有缺少目标或候选不足时才 `list_apps(query=...)`。查询仍覆盖完整 Launcher Catalog，但默认仅返回 10 个候选、定向查询上限 20；精确命中时只返回精确候选，重名保留多个结果，模糊匹配不自动启动。空查询或大页面需显式 `browse=true`，仅用于用户需要浏览 App 清单的任务。观察用于屏幕动作，已有动作回执的当前画面无需重复 observe；最终 finish 仍重新观察验证。此为平台 Adapter 的发现和回传优化；0.6.0 已接入同源 Core / Search，后续共用能力与验收边界见下文。

官方 OpenAI 的 GPT-6.1 Sol / GPT-6 Astra Tool Calling 使用 Responses API；OpenAI-compatible proxy 的 Chat Completions 是否能转换工具请求由该 proxy 决定。App 保留用户连接协议，不自动替换已填 Endpoint。依据：[官方 Function Calling 文档](https://developers.openai.com/api/docs/guides/function-calling)。

手机任务的界面文字与截图会发给当前模型服务；可在对话设置关闭 Phone Use，也可随时停止。截图仅保留在运行中的内存，不写入相册、日志、Room 或 sync；密码节点不导出，系统禁止的截图不会绕过。API 30 起支持截图，API 28/29 只提供节点观察；API 34 起优先窗口截图以排除停止浮层。可选择 Display；节点与图片坐标属于同一窗口，窗口变化后旧操作会被拒绝。back/home 是系统全局动作，只在主 Display 提供。

任务期间有悬浮「停止 Melo」，也可以回到页面停止。最多 30 次工具调用 / 10 分钟，连续三次失败停止；进程或服务中断后不会自动恢复操作。执行记录保存在本机，只记录目标、工具名、简短结果及模型结束语，不保存原始界面、截图或输入字段内容；不进入 portable export/sync。模型结束语需结合真实步骤核对，不视为任意 App 的任务成功保证。用户请求的查询摘要与最终回复属于正常 Chat 文字，参与既有文字资料同步；本机设备记录仍不导出 / 同步。

开发只用 Fixture：Debug 的「系统 → 添加本地 Fixture」会明确显示模拟回复，不访问模型服务。Release 禁用 Fixture。不会从环境变量或桌面目录读取现有账户或凭证。

生产连接要求 HTTPS，认证请求不跟随 Redirect。Credentials 仅保存在设备本地 Keystore AES-256-GCM 中，不进入 Room 文档、sync、export 或 WebView。Android backup 和 device transfer 均排除本机数据；使用显式文字资料 export/import 迁移，凭证需要重新配置。

## Search 配置与当前边界

「系统 → Web Search」选择 Brave Search API 或兼容 HTTP Backend，**打开「启用 HTTP Search」开关**，填写对应 Search Key 后点击「保存 Search 设置」。只选择 Provider 或填写地址/Key 不会自动启用。Provider 默认值、Tool Schema、Router、来源 / freshness 和 Loop Guard 来自 `shared/agent`；手机不依赖桌面在线。兼容接口使用 POST `{query,maxResults}`，返回 `{results:[{title,url,snippet}]}`；Brave 的 GET / header 编码也由同一 Core 生成。

Responses 连接可点击「验证 Hosted Search」，此操作会发起一次真实模型搜索并计入服务用量；开发验收仅用本地 Fixture。仅选择 Responses / 模型名不代表服务支持 Search，必须观察到结构化 completed 回执；验证绑定 endpoint / model / Key，24 小时后重新验证。没有 Backend 时如实提示不可用。

Search Key 本机 Keystore 加密、绑定具体 endpoint，不使用模型 Key；留空保留、明确勾选后清除，不进入导出 / Sync。两端共用配置结构与默认策略，尚未自动同步非秘密 Search 设置。网页读取目前 Android 支持直接文本 / 静态 HTML，不跟随 Redirect；动态页面和实时营业状态不能凭抓取时间认定。

0.6.0 (14) 已完成 Emulator 的 Cover / 展开尺寸检查，并同签名覆盖安装 Fold6 / One UI 8.5；展开模式启动及原 11 Chat / 1 角色、Accessibility 设置保留核对通过。本次仅安装与启动，未发真实模型 / Search 请求，实机 Core 执行、两种姿态功能与切换仍需验证。iOS 同源 bundle 与 Adapter 源码已有，生产 Loop 未切换；Skill 调度 / Context / Memory / Tool history / Task Cache 继续分模块迁移。详见 [开发证据](../docs/shared-agent-search-20261018.md) / [装机证据](../docs/evidence/shared-agent-fold6-install-060-20261018.json)。

0.7.1 (16) 已通过 153 Node / 117 JVM、Lint / Debug / R8、49 Fixtures 与外屏 18 + 展开 10 次 Emulator 执行，并同签名覆盖 Fold6；原 16 Chat / 1 角色及两项 Accessibility 设置保留。原 Chat 的真实受限重试已触发 Brave Search、返回 5 个来源并读取 1 页，没有导航或操作其他 App。[原因、修复和准确边界](../docs/brave-search-retry-fix-20261019.md)。

## 数据与跨端同步

可配置现有 mobile-sync 服务的完整 HTTPS `/v1/sync` Endpoint 和至少 32 字符 Token。服务部署方式见仓库 `mobile-sync/`。Debug HTTP 仅允许 localhost、127.0.0.1 和 Android Emulator 的 10.0.2.2。

共享 schema 和 8 MiB budget 会在数据进入本机前校验。删除使用 tombstone；workspace 并发版本保留到显式处理；消息、任务与接力的身份冲突会拒绝合并并保留原数据。Credentials、图片文件和本机偏好不参与 portable snapshot。文字资料 import 是合并操作。

运行中的 user prompt 先落盘，assistant 仅在有效 completion receipt 后落盘；partial 内容单独记录。Activity recreation 不取消请求，后台请求使用带取消按钮的 Foreground Service。系统终止进程后，下次启动标记 interrupted，允许显式重试；不会自动重新发起计费请求。

## 桌宠（0.8.0）

「系统 → 桌宠」打开开关后，金冬天（默认）或大肥鱼常驻在其他 App 上面，Melo 退到后台也留在屏幕上，直到在同一页关闭、长按菜单选「关闭桌宠」或点常驻通知的「关闭桌宠」。实现是 `pet/PetOverlayService.kt`：`SYSTEM_ALERT_WINDOW` + `TYPE_APPLICATION_OVERLAY` 的自有前台服务（`foregroundServiceType="specialUse|microphone"`，清单 `<property>` 写明用途），不依赖无障碍服务。

- **窗口只有她身体那么大**：导入脚本用 alpha 通道量出每段动作的不透明包围盒，悬浮窗按当前动作的包围盒（加 6 px 边）布局，WebView 舞台在窗口内偏移；待机时窗口约 158×190（舞台 480×270 单位），放烟花等大动作时临时放大，其余屏幕照常点击。气泡和长按菜单是另外两个窗口（气泡不可点）。
- **触摸**：拖动移动，松手贴最近的左右边并记住位置（`PetPreferences`，SharedPreferences，不进同步/导出）；单击从 5 个点击回应里随机播一个；双击开始语音输入：播「东张西望」并出「我在听…」气泡，`SpeechRecognizer` 在服务里监听（前台服务临时加 `microphone` 类型），识别结果发到专用「桌宠」对话（记住 id，删除或归档后重建，用当前默认模型连接），回复用 `TextToSpeech` 朗读并在气泡显示开头（超过 80 字提示到 Melo 看全文），朗读时单击停止；长按菜单：关闭桌宠 / 换成另一皮肤 / 打开 Melo / 停止朗读。思考、等流式回复、出错分别播「工作状态-思考冒泡 / 忙碌点按 / 垂头叹气冒汗」，收到回复播「雀跃庆祝」。
- **自动动作**（`PetScheduler`，纯 Kotlin，JVM 测试）：按桌面版规则优先待机；启动、点击与非待机动作结束后休息 30–60 秒（设置页可改基准）只播待机，到期按权重 idle 10 / turn 5 / move 5 / 其余按类别权重随机抽；「东张西望」播完翻转朝向，文字类动作不镜像。
- **动画播放**：悬浮窗里的透明 `WebView` 加载 `assets/pet/player.html`，两个 `<video>` 交替播放打包的 VP9+alpha WebM（Chromium 内核软解），JS 把 ready / playing / ended / error 回传给服务决定下一段。
- **设置页**：开关（先引导「显示在其他应用上层」，再请求通知与麦克风权限）、皮肤、大小、自动动作与间隔、识别语言、朗读开关、后台运行（跳系统电池优化与应用信息，三星 One UI 需在应用信息「电池」选「不受限制」）。锁屏不显示悬浮窗是系统限制。

### 素材：导入、打包与 Git 边界

素材不进 Git。`android/app/src/main/assets/pet/catalog.json`（提交）记录动作目录、两套皮肤每段的文件名 / SHA-256 / 时长 / 包围盒、来源 revision 和 Release 包；`assets/pet/skins/`（忽略）放实际 WebM。

```bash
# 在有桌宠源目录（/Users/mortred/Documents/New project/desktop-pet）的机器上重新导入；可重复，源 revision 变化时按 hash 增量重编
node android/scripts/import-pet-skins.mjs import [--width 480] [--crf 32] [--jobs 3] [--skins winter,fish] [--force]
node android/scripts/import-pet-skins.mjs verify      # 本地媒体与 catalog 是否一致
node android/scripts/import-pet-skins.mjs bundle --tag android-pet-assets-1   # 打 zip 并把 Release URL 写进 catalog
gh release upload android-pet-assets-1 .tmp/android-pet-assets/<zip>          # 发布后其他机器 / CI 自动下载
```

金冬天来自 `skins/winter/winter-animation/*.webm`（960×540 → 480×270，30fps，libvpx-vp9 CRF 32，alpha 保留；导入时核对 `manifest.json` 的 revision 与每段 hash，源包重建中会拒绝）；大肥鱼来自 `upstream/assets/webm/`（dsh-pet v0.3.7 `90ddd827`，MIT；640×360 → 480×270，24fps）。当前 catalog：金冬天 74.6 MiB、大肥鱼 58.4 MiB，zip 133 MiB，Release `android-pet-assets-1`。

Gradle 任务 `preparePetAssets`（`preBuild` 依赖）每次构建按 catalog 校验本地媒体的大小和 SHA-256；缺失或不一致时从 catalog 记录的 Release URL 下载 zip（校验 zip SHA-256 后解压，只接受 `skins/` 下条目），没有 URL 就报错并提示先导入。CI（`.github/workflows/android.yml`）不需要额外步骤。仓库没有 git-lfs，这是替代方案。

纯 JS 导入逻辑在 `scripts/android-pet-assets.js`，测试 `scripts/android-pet-assets.test.js` 由日常 gate 自动发现；Kotlin 侧 `PetSchedulerTest` / `PetDialogueTest` / `PetCatalogTest`（含「catalog 必须记录可下载的 Release 包」）随 `testDebugUnitTest` 运行；`PetOverlayFlowTest` 在 Emulator 上用真实悬浮窗、注入触摸和 Fixture 识别器验证解码、单击 / 拖动 / 长按 / 双击 → Fixture 模型回复 → 气泡与专用对话，以及换肤与关闭。真实语音识别、三星省电与真机未在本机验证，见 [verification.md](verification.md)。

## Samsung / Fold 验证边界

0.5.1 (13) 已覆盖安装 Fold6，原 10 Chat / 1 角色和其他辅助服务保留。folded 真实模型首轮 12 步因旧页面 / 窗口恢复受阻；手动退出旧搜索页后，同 Chat 复测 5 步 / 23.806s 读取「设置」并重查完成，两轮均无 list_apps。跨包搜索页恢复仍待修，不能把受控复测视为所有起始状态通过；[详细证据](verification.md)。

目标机型 Galaxy Z Fold6 / One UI 8.5。0.5.0 最终签名包已在实际 SM-F956B（Android 16 / API 36，One UI property 80500）覆盖安装；展开模式真实模型普通 Chat → Maps 当前查询 → 上下文追问 → 原 Chat 续答通过。0.4.2 曾分别验证两种模式的微信截图；这些历史结果不能替代本版 folded 实机查询。详见 [Chat Phone Use 交付](../docs/chat-phone-use-20261017.md)。

小于 600 dp 使用 bottom navigation，展开至 600 dp 以上使用 NavigationRail。无固定 orientation 或 aspect ratio；使用 system bar / IME insets，scene viewport 随窗口更新；页面、所选对话和文字草稿随 Activity recreation 保留。

自动验证与实际证据见 [verification.md](verification.md)。后续真机验收仍需覆盖 cover → 展开 → 分屏、Samsung Keyboard、权限、Back gesture、锁屏和省电策略。本版小红书、folded 查询、Samsung TTS / 语音服务、分屏 / 省电和 Fold Cache 布局隔离仍未验收；微信独立输入后置。

当前 Android 连接采用 API credentials；未移植 iOS 的 ChatGPT OAuth、图片生成/编辑和桌面 tool execution。手机图片输入使用用户选定图片；同步不传输图片文件。这里不声称与桌面或 iOS 的全部功能等价。
