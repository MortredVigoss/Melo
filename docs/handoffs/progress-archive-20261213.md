# 2026-12-13 归档的旧进度全文

保留旧条目，调整相对链接并添加索引锚点。

<a id="entry-001"></a>

## 2026-12-02 — Agent Board skill 库接入＋Fold6 装机（Qwen4 Max）

Board room「统一所有AI MCP和skills」收尾：Melo Android 新增 board_skill_search / board_skill_get，读 Yang 的 Agent Board 私有 skill 库（Board HTTP 接口 agent-board 84a319a 已上线）。
共享内核 tools.js 加两条 COMMON_TOOLS 声明＋boardSkillsRequest/boardSkillsResult 两个 op；config op 加 board 键（加法契约，iOS 收同一重建 bundle，Swift/桌面注册本轮未动）。
Android：BoardSkillsAdapter 只做 HTTP/TLS/凭证，token 进 CredentialVault（id board:<sha256(endpoint)>），请求绑定凭证地址＋skills 路径；设置页加 Agent Board 区，保存 Search/Board 互相 merge 不清空对方。
Core 482/482、JVM 350/350（含 BoardSkillsTest）、Lint/Debug/Release 全过；扩大快速档 run-M0vWJF 仅因本 WSL Playwright 环境红（23 browser-launch＋4 playwright-cli PDF）＋1 个单跑 35/35 过的 deadline 时序项。代码提交 14efa8fd（推送前脱敏：设置页示例去私有域名、回执去 adb 地址），随 docs 提交推送 origin claude/voice-bridge-20261108（Muse 卡 t261202-f77c）。
Fold6 无线 adb 覆盖安装：装前后完整容器各 2646 文件逐个 hash 一致（0 增删改），3 库 quick_check ok，机上 base.apk SHA-256 与测试构建逐字节一致，冷启动 ok 无 FATAL；对话/连接/凭证/偏好原样。私人备份仅本机。
装机时用户正在用手机（Amazon/OpenCode/X），未抢前台；Board 地址＋token 填写与真实 search/get 调用验证待手机空闲。[链路与证据](../board-skills-20261202.md)

<a id="entry-002"></a>

## 2026-11-28 — 评测在模拟器上跑通，settle 拿到第一个真实读数（Claude Opus 5）

用户提供 Bedrock key 并要求用便宜模型。新增 `BenchCredentialSetup`（androidTest，显式 opt-in）把凭据与连接
写进 Keystore——vault 是 Keystore 加密的，adb 写不进，key 只以推送文件的形式进设备、用完即删、不进源码/
参数/trace/commit。`MobileTaskBenchmarkTest` 的模型改为可配、默认 `us.anthropic.claude-sonnet-5-5`
（原写死 Opus），`readyTimeoutMs` 可配，报告加 `model` 字段。
已验证：该 key 对 Bedrock 的 anthropic 端点在 `x-api-key` 与 Bearer 下都返回 200，所以 `ModelClient` 不用改。
**第一个真实读数**（`settings_search`，两次都 achieved 且 visibleGoalVerified，wall 14.7 s / 11.4 s，
模型 5 次 / 4 次）：`device.settle` = `{no_change:4, quiet:1, stable:1}`，6 步合计 3,461 ms，
固定 650 ms 本会是 3,900 ms，**只省 439 ms，占任务总耗时不到 4 %**。
**最重要的发现**：`no_change` 占 4/6。`intent` 与 `tap` 之后 600 ms 内没有任何计数事件，因为
`onAccessibilityEvent` 只认 `event.windowId == windowId`，而这两个动作会换窗口——事件被丢弃，于是
settle 在最常见的两类动作上几乎没起作用。修它要动 `generation` 的语义（同时服务 `stale_screen`），
单独一轮。而既然 settle 只占 4 %，**Speculation 与 Reasoning 回传才是大头**；本次评测的首要价值是纠正了
这个优先级。
四个环境坑已记录：AGP 的 `connectedAndroidTest` 跑完卸载 APK 会清掉凭据（必须用 `am instrument`）；
`/data/local/tmp` app 读不到；`saveConnection(conn, null)` 只能更新已存在的连接；不能提前开无障碍，
否则 benchmark 那次 `settings put` 是 no-op、系统不 bind。浏览器类任务需要 host 静态页，尚未跑。
[读数、链路与跑法](../android-settle-port-20261128.md)

<a id="entry-003"></a>

## 2026-11-28 — settle 的结束原因进 trace（Claude Opus 5）


前两步的实际效果此前完全无法观察：`settleAfterAction()` 丢掉了返回值，没人知道生产路径上走的是哪条分支。
按 §3 在动码前写出链路与边界（专项文档 §15–17），这次流程做对了。
`DeviceSettle.settle` 的返回类型改为 `DeviceSettleOutcome(how, ms, samples, sawBusy, sawTruncated)`——
只记一个枚举不够，因为 **CAP 有三种完全不同的含义**：页面真在加载（`sawBusy`）、读树一直失败
（`sawTruncated`）、或者屏幕确实整个预算内都在变。调用处 emit `device.settle`，连 `capMs` 一起记，
这样日后用 debug 广播切 `settleRule` 做 A/B 时，trace 自己能说明那轮跑的是哪套参数。
核对点已验证：`scripts/eval-loop-traces.js` 的 `inspectTrace()` 全部精确匹配它关心的 `type`，
`unknownEffects` 只看 `tool.result`，所以新事件类型既不抛错也不被算进既有指标。
`LoopTrace.emit` 首行 `captureScope() ?: return`，无 trace scope 时静默返回，内部异常由它自己的 worker
吞下并计入 `errors`——所以 trace 失败不会影响动作结果，这一点必须保持：settle 的 trace 是诊断不是业务。
检测：JVM 391/391（第二步后 387，新增 4）；`android.mjs check` 全绿。
**仪表装上了但还没有读数**：要读数必须在模拟器上跑真实任务（需真实模型凭据）。本次新建的评测模拟器
`Melo_Benchmark_36`（1080x2340，快照 `bench`）已就绪，见专项文档 §14。
[链路与结果](../android-settle-port-20261128.md)

<a id="entry-004"></a>

## 2026-11-28 — settle 接上采样端与动画检测（Claude Opus 5）

用户质疑第一步不做 busy / 动画检测是不是偷懒。复查后确认两个理由一个错一个弱：`class_name` **本来就在**
节点 JSON 里（第一步用 `cut -c1-120` 截断 grep 输出后误判），而且 busy 判定根本不需要经过 JSON——`sample`
在 service 内部执行，可直接读 `AccessibilityNodeInfo`，不动 observe 输出也不动脚本指纹；动画 streak 只是
约 12 行纯逻辑，`onAccessibilityEvent` 早就拿到了 (windowId, className, eventType)。真实原因是第一步把
"小改动"的边界划在"不碰 service 内部"，正确的边界是"不碰对外契约"。纠正已写在专项文档 §6 顶部。
新增三块纯逻辑：`DeviceScreenBusy`（只认 ≤20 字符的短标签；determinate 进度条带 range 不算加载；中文词表
本次自补，OpenPhoneUse 只有韩英）、`DeviceScreenHash`（不含坐标；短标签数字归零，长文本数字照算）、
`DeviceAnimationWatch`（同源事件在 250 ms 间隔内连续 800 ms 判为动画）。
动画事件**不更新** `lastEventAt`，但 `generation` 照旧计数——改后者会动 `stale_screen` 判定，超出范围。
**设计取舍**：最终不传 `baseline`（tooEarly 保护）。`observe()` 的哈希带 `MAX_EXPORTED` 截断与 `ScreenMask`
掩码，与 `scanScreen` 不可比，两处同步必然 drift；单独再遍历一次约 140 ms，占预算五分之一。顶住缺口的是
"只在有事件后才采样"和"内容在到达时两次采样必不同"，剩余边界要真机数据，形参已保留。
**不变量**：`scanScreen` 的任何失败都转成 `truncated = true` 而不抛异常——settle 只是等待，不该把动作判成失败。
检测：JVM 387/387（第一步后 364，新增 23）；`android.mjs check` 全绿（Lint/Debug/Release/R8）。
`capMs` 仍为 650，未动。Emulator 与 Fold6 未执行，真实模型未调用；省多少毫秒、动画阈值与中文词表在真实 App
上是否准确，**全部未实测**，只有机制推演。[链路、取舍与风险](../android-settle-port-20261128.md)

<a id="entry-005"></a>

## 2026-11-28 — 动作后等待改为条件化 settle，参照 OpenPhoneUse（Claude Opus 5）

用户要求"把 OpenPhoneUse 的经验提取过来，直接把 implementation 做完"。本条是第一块：动作后的等待。
**流程偏离**：先写码后补 §3 的执行链路与审计边界，违反"修改前写出"；下一块按规范先写链路再改码。
原 `MeloAccessibilityService` 每个非 observe 动作后无条件 `delay(650)`，对画完的屏幕太长、对还在取内容的屏幕没用。
新增纯逻辑 `DeviceSettlePolicy.kt`（五个结束条件取最早：NO_CHANGE / QUIET / STABLE / ANIMATED / CAP；三条否决：
busy、truncated、以及"屏幕与动作前相同且不到 firstEventMs"——后者正是 11-14 计划里 S2 放弃的那个顾虑）。
参照 OpenPhoneUse `service/IdleWaiter.kt`（MIT，归属写在文件头）重新实现，未复制源码。
**设计承诺**：`capMs = 650`，等于它替换掉的固定等待，所以永不安静的页面（地图、视频、流式列表）最坏情况不变，
本次是纯增量；提高 cap 换取慢页面读得更准是独立权衡，需设备评测给证据，已用测试钉住该决定。
采样端（STABLE / busy）与动画检测本次未接通：前者需要节点 JSON 补 `class_name` 与 range 标记，会动脚本指纹；
后者需按 (windowId, className, eventType) 跟踪，均属独立改动。现有 `settle(1200,350,3000)` 在 collect 路径未动。
检测：gradle JVM 364/364 通过（同树基线 347），新增 `DeviceSettleTest` 17 项；`node scripts/android.mjs check`
全绿（lintDebug、lintVitalRelease、assembleDebug、assembleRelease 含 R8、testDebugUnitTest）；`npm run scope` 报
受影响功能无、另一端无需核对；快速档通过（`.tmp/test-runs/run-qcCTSE/`）。Emulator 与真机本平台未执行（无 AVD），
真实模型未调用，不称手机验收。
[链路、边界与参数理由](../android-settle-port-20261128.md)

<a id="entry-006"></a>

## 2026-11-16 — 用户授权安装后台交付修复Fold6（GPT-6.1 Sol）

用户明确“帮我安装”；安装前备份/校验按用户要求转后台，成功回执后继续，02:39覆盖a18b23d6 Debug，install-r Success，base.apk SHA-256与已测试构建一致（7bc9c0e9…），版本仍0.10.13/37。
前后完整内部容器各2,621文件与手机逐个hash一致，两个数据库quick_check正常；49对话181消息/50设备运行/2连接ID、默认连接、完整保存state及凭证保持，pet/background/shell偏好逐字节不变。
原Accessibility列表/总开关保持且Melo绑定，主屏仍同一个OpenCode窗口；没有启动Melo/其他App、自动导航/transfer/自检/录音/模型请求，没有开关变更或推送。私人备份仅本机 `.tmp/fold6-delivery-install-20261116-a18b23d6/`。[安装边界](../android-background-delivery-20261116.md)

<a id="entry-007"></a>

## 2026-11-16 — 后台任务交付生命周期修复（GPT-6.1 Sol）

用户要求继续修复“后台导航报告完成但打开Maps无导航”。私人trace证明开始/页面校验在临时副屏，收尾销毁内容；不据此推断OEM服务精确停止时刻，不重放那次操作。
通用delivery=read_result/app_state；临时后台不能交付app_state或遗漏delivery，失败finish清旧proof。显式phone_open(background=false)经原生确认移动同一owned task到主屏，release后重新观察，不重新launch/不常驻副屏/不做Maps关键词规则。
拒绝/撤权/取消/错App/非主屏零transfer，未知/cleanup失败封锁重发。修复Tree双读root Race及转移后Accessibility窗口到达的只读settle。
JVM347/347、Core474/474、Lint/Debug/Release/R8、Native37/37＋真实Shizuku2/2与shell-UID全探针通过，含转移中撤权release仍执行/零新主屏读取。扩大Gate run-vCv74e JS3651过/27败/1取消/13跳，Swift未执行，不称全仓绿；详见[链路与证据](../android-background-delivery-20261116.md)。
未装Fold6/新模型/手机任务/推送；API37和真实Maps/持续运行待用户新授权验收。坚持主屏不变时明确未完成，本阶段不新增永久后台lease。

<a id="entry-008"></a>

## 2026-11-16 — 静态桌宠与UI capability合并安装Fold6（GPT-6.1 Sol）

按用户明确“做完一起安装”及后续不加重复按钮的方向，01:10覆盖安装372f94ef（含c45d001f），APK hash与已测试构建一致、install-r Success；版本仍0.10.13/37。
前后完整容器各2,394文件与手机逐个hash一致，DB quick_check正常；49对话175消息/50设备运行/2连接/默认连接/完整保存state及凭证保持。pet/background/shell偏好逐字节不变，没有自动选静态或开启麦克风。
原Accessibility保持并绑定；用户主屏仍同一小红书窗口，未前台启动Melo/其他App。备份停止桌宠，等用户下次打开Melo按原偏好恢复；未录音/任务/模型/推送。[安装与验收边界](../android-pet-static-20261116.md)

<a id="entry-009"></a>

## 2026-11-16 — 静态桌宠选项，复用原双击语音（GPT-6.1 Sol）

用户最初要求按钮并授权完成后一并安装，随后要求复用桌宠/加静态选项并指出双击已有语音；最终不新增重复麦克风按钮或第二Service，原双击开始/单击发送/双击取消/长按保留。
新增默认false静态显示偏好，内置皮肤提取一帧转ImageView并销毁自己的WebView，自定义图片保持；恢复动画不重建对话或重置原配置。语音/模型/确认链路不变。
先byte-for-byte port原播放器初始化9aba77a6后改行为。冷启动暴露file-origin canvas taint，改本机AssetLoader同源并拒绝外部导航；保留首轮失败。透明合成截图的底层App色差断言改为实际可见drawable像素hash，不删核心稳定/无播放器断言。
JVM344/344、Lint/Debug/Release/R8、30项Native及快速档run-Pti4Vy通过。ASR/耗电/实际Fold6静态待用户验收，不声称与纯按钮完全一样；授权安装随后执行，包含c45d001f UI capability。[链路/证据](../android-pet-static-20261116.md)
