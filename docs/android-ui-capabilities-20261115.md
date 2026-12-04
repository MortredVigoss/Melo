# Android UI capability-driven operations

## 意图、基准与边界（修改前）

用户允许修改并强调从 high level 修复，禁止围绕某个计算器/App/表达式写 special-case。基准 e4f89baa；既有未跟踪 ios/scripts/__pycache__/ 保留。真实记录只读副本存于私人 `.tmp/fold6-calculator-inspect-20261115/`，不入 Git：UI Tree 已在用，每次按键独立模型往返；editable 只描述控件角色，不保证 ACTION_SET_TEXT。不能以这份记录声称三星接受整段输入，它没有实际试过。

方案：capability-driven observation + 优先高粒度现有 tools（9/10，用户已同意）先做；新增安全 Batch（后续独立阶段）不能通过复用旧 node_id 或省略确认拼出来。本阶段没有新增 canonical action、权限、App 特判或字段/表达式翻译，也不新增 Shell fallback。预期减少可整段输入的操作轮数，不承诺尚未实测的模型选择或速度。

## 执行链路与审计范围

- Foreground：SharedChatAgent / DeviceAgentClient 发送 PhoneTools.specs + GUIDE → PhoneTools.canonical → DeviceActionSession / DeviceAgent → RoutedDeviceExecutor → MeloAccessibilityService.perform（原 task/权限/read-only/secret/freshness 检查）→ type_text 复核当前 actionList → ACTION_SET_TEXT 一次 → 原 readback / submit → observe → NodeActions.read → nodes.actions + OutlineNode.actions → ScreenOutline.render → DeviceModelText.render → 模型。
- Background：相同入口 → RoutedDeviceExecutor.perform（原 screen/owner/secret/confirmation）→ BackgroundLink Binder → BackgroundService.onTransact（UID/协议/锁屏）→ BackgroundDisplayRuntime.act → BackgroundTree.read 的 fresh node/actionList → ACTION_SET_TEXT 一次 → 原 readback / submit → observe / capture → NodeActions.read → nodes.actions → RoutedDeviceExecutor.result / ScreenOutline → 模型。
- NodeActions 仅将原生 action IDs 映射为固定 allowlisted capability 名称，不传自定义 action label，不用 class/App 名推断支持。editable=true 且未暴露 set_text 的输入仍可观察，但不宣称可以写入；disabled/secret 不公开可执行动作。actions=[] 与缺字段（旧/未知观察）区别保留。
- 状态与契约：仅 additive Android observation 字段；现有 nodes/targets/latest/outlineKeys 进程缓存与 task-owned display 不改所有权；Room/连接/凭证/脚本配置没有迁移或写入。反向消费者 DeviceModelText 隐藏 raw nodes，因此必须在 outline 显示能力，否则模型仍看不到。原 completion evidence 的 quoted text 不变。
- 安全：能力只是操作可用性，不是授权。输入前用实时 actionList 复核；未支持时未 focus/未写入，返回 not_started 与新观察。已写入但 readback/submit/观察失败保留已执行/未知状态，不重试、不改坐标或主屏。提交仍走原单独敏感判定；不因为 set_text 可用就自动 submit。

覆盖：PhoneTools（模型入口与指导）、NodeActions（固定词汇与过滤）、两端 native captures、ScreenOutline/路由的消费、前后台 text 执行 preflight、相关 JVM 与 native fixture。停止于 Android Accessibility/OEM implementation：声明支持仍可能返回 false，仍须原回读与失败规则；真实模型/OEM输入行为需用户后续授权验收。shared/agent/phonePolicy、iOS、desktop 的 canonical action/协议不改，既有 conformance 检查继续覆盖；本阶段不做新增 Batch、坐标、截图、voice 入口或系统权限改变。

## 验证计划

JVM：固定动作词汇、不由 editable 推断 set_text、disabled/secret 过滤、unsupported 效果零执行；outline 已知/未知能力与输入值/原 quote 证据；PhoneTools 通用高粒度指导与工具契约。Native：真实 EditText 整段 ASCII/中文输入回读、editable 但未声明 set_text 的控件未写入、能力刷新/拒绝与不提交；后台 Emulator fixture（shell UID）和前台生产 executor，确保不依赖任何业务 App。Android JVM/Lint/Debug/Release + scope/test:plan/快速档；不能执行或失败阶段如实记录。未授权安装/操作手机/模型调用/推送。

## 实现与验证结果

- 实现：NodeActions 统一映射 `click,long_click,focus,set_text,submit` 的真实 actionList；disabled/secret 不公开动作，不输出自定义 action labels。原始 nodes additive `actions`，outline 对输入/有动作的控件显示 `actions=...`（输入明确无动作显示 `actions=none`），无动作的普通文本/列表不增加噪音。前后台共用 capability 词汇，模型 GUIDE 与 phone_type description 优先整段值、回读后再提交，没有新增模型工具或 canonical action。
- 执行：前后台写入前复核 `set_text`，Focus 之后再次复核实时节点；不支持时未写入/未提交，带失败与观察，前台返回 fresh_screen/not_started。前台 ACTION_SET_TEXT 返回 accepted 后立即标记 applied，避免后续回读异常丢失已写入状态。原敏感确认/secret/read-only/身份/所有权/取消机制保留，能力不替代授权。
- JVM **341/341**、无失败/跳过；含新增 NodeActions4、outline1、PhoneTools1。Lint/Debug/AndroidTest 编译通过；Release/R8 通过。初次 Lint 指出API28路径缺少显式API30 guard，已修而非suppress；随后两个Gradle并发共享Kotlin缓存产生cache registration/编译错误，记录原失败后改为单个串行Gradle、非incremental编译重新验证通过，没有删缓存或弱化门禁。
- Emulator Native **21/21**（PhoneStepsFlowTest12、BackgroundRoutingFlowTest7、BackgroundBinderFlowTest2）：整段ASCII/中文/结构文本，实际写入次数=3、无自动提交；能力在observe后撤回，仍editable，Focus/写入调用次数=0且内容保持，拒绝带新screen；后台outline实际把capability送入模型文本。原只读/secret/handoff、滚动、截图、intent、模型mock Loop 等原用例一起通过。仅更新原outline精确断言的新增actions后缀，不减少原状态/box/quote断言。
- 真实shell-UID后台runtime probe通过：native actionList capture、editable无set_text时零Focus/写入/提交计数、ASCII/中文/长输入回读与提交、点击/滚动/截图/Back/释放/主屏连续性；既有Shell helper输出/timeout/EOF取消也通过。这里是app_process runtime probe，**不是新的Shizuku UserService输入集成或Fold6验证**；此前真实Shizuku自检绑定证据仍只属于keyguard阶段。
- 快速档 `run-cCe6qv` JS12/12、文档链接通过；运行器在Linux跳过Android的提示由上述显式Gradle/native补齐。全部本轮日志、首轮失败、相关XML和摘要保存 `.tmp/android-ui-capabilities-20261115/`。Debug APK SHA-256 `5fb5ceb94daa8d41e1b8ac8a448788bf59927a742c25005bc90d5db9156f8779`。

边界：未安装/操作手机、未新调用模型、未推送/合并；未跑全仓完整Gate，既有JS/WebGL失败未处理。原真实记录不是新版本验收，不声称三星计算器接受ACTION_SET_TEXT、不声称模型请求数或速度已经改善。没有新增Batch；不能整段写入的custom keyboard仍可能逐步点击，其安全批量执行是后续独立阶段。没有voice入口改动。
