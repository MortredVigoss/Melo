# Android 后台操作：Shizuku 接入

用户 2026-11-15 恢复后台操作，选定先用 Shizuku。沿用分支 `claude/voice-bridge-20261108`，不推送、不自动安装。任务结束不回 Melo。

## 方案与范围

- Shizuku：本次选定。手机已有该 App；使用 MIT 的 API/provider 库。先做一个任务、一块屏，不实现多屏并行。
- 自连 ADB：另需配对、密钥和连接管理，本次不做。
- Termux：可做文件处理，但不能代替后台屏的系统权限通道，本次不做。

参照 dsh-Go 的机制，独立重写；不复制其 AGPL 或 Phase 派生源码。第一阶段只提供用户手动授权及本地通道/建屏自检，不向模型声明后台操作可用。

## 执行链路与审计边界（修改前）

入口：`DeviceAgentScreen` 的用户按钮 → `BackgroundAccess` 检查 Shizuku 是否运行/授权 → bind UserService → Binder 的 probe/self_check → `BackgroundService` 检查调用者 UID → DisplayManager 创建 VirtualDisplay → 读取实际 displayId → finally 释放 VirtualDisplay 和 ImageReader → 回执显示在同一页面。

共享状态：BackgroundAccess 的 Binder、ServiceConnection、连接结果；Shizuku 的用户授权由其自身管理。第一阶段不写 Melo 用户数据库、文件、模型历史和配置，不改变 foreground DeviceExecutor。断线清空连接状态；取消等待时 unbind；自检拒绝锁屏；异常返回稳定 code，不显示含私人内容的 exception message。

覆盖：Android Manifest/provider、依赖、R8 入口、权限按钮、Binder 协议、调用者身份、UID、连接/断开、建屏与 finally 清理。

停止：到 Android 系统服务和 Shizuku API 边界；不修改 Shizuku。JVM 只能验证纯策略，真实 Binder/建屏需要获得授权的设备。iPhone/desktop/shared core 未改。第一阶段不启动其他 App、不输入、不执行任意命令、不访问 Download。

## 阶段

1. 通道和建屏自检：代码完成，构建通过；真实通道和建屏尚未验证。
2. 后台 App 打开、截图、树读取、输入及主屏不变验证：核心实现完成；Android 16 Emulator 的真实 shell-UID 驱动探测通过。
3. 接入 phone_open(background=true)、独立屏幕身份、任务取消与清理：实现完成，宿主路由的确定性测试通过。实际 Shizuku 绑定未在设备验收。
4. 独立 android_shell，每条命令原生确认，超时/取消结束进程组：实现完成；Emulator 的 helper 正常退出/timeout/父进程 EOF 测试通过；真实 Shizuku UserService 全链路未验收。

## 实现状态与限制

- 两个开关均默认关闭，位于手机助手页；只能在用户授权 Shizuku 后手动打开。模型不能自行授权；Shizuku 管理器页面只读。建屏自检使用独立 tag，不会解绑活跃任务的服务。
- 生产 Chat 与旧独立 Loop 都经过 RoutedDeviceExecutor。前台执行器保持原实现；后台显式 phone_open(background=true)，只接受 App，不接受 URL。
- 后台支持 observe/image、节点 tap/long、type/readback/submit、定向 scroll、collect 和 Back。背景数据复用原生 nodes 与 ScreenOutline。截图暂不画编号，坐标手势、实时预览和后台 workflow replay 尚未实现，拒绝时不回退到主屏。
- 提交输入框不重写内容；避免把导出时截到 300 字的输入内容当作完整字段写回。没有 IME action 的后台框使用指定 display 的 Enter，提交仍需逐步原生确认。
- 屏幕 id 包含 b:、task owner、进程 instance 与单调序号；重开 display/换进程不复用旧 id。动作前重读目标，校验实际包/UID、semantic fingerprint 与唯一性。fingerprint 使用 role/label/view-id 和行上下文，不使用重新注册会变化的 window 数字 id 或动画中的 bounds。
- UiAutomation 每次短注册/注销，不 suppress 用户的无障碍服务。首次 window/root 交付最多等 1.2 秒；拿不到前台应用树则失败，不取后方窗口。缺失 child/截断/秘密字段/卡号或身份证号时不附截图；黑帧和超过 400 KiB 的图省略。节点 JSON 限 60,000 chars，留出 Binder headroom。
- collect 在宿主执行多个分页读/滚动，默认 10、最多 30 页；有界总时间和输出，连续无新增、列表消失、用户插话等明确停止；不产生分页模型请求。
- 任务停止、断线、handoff、完成都收尾。release 后查询该 display 上的任务是否已清空；未确认清理报错，不把它说成通过。自检和任务不共用服务 tag。设备租约在数据库 I/O 前保留，防止两个 Chat 在建立 session 时互相覆盖。
- android_shell 对模型是单独工具，沿用宿主 canonical phone_action(action=shell) 的公共计量/回执契约，执行进程与显示屏进程分离。每条命令全量原生卡片确认；长命令可滚动查看，按钮不被顶出屏幕。不存在 task/app 级命令豁免。
- shell 使用新 session 的 helper；host 先核对 PID/PPID/PGRP/session/UID，再放行真正的 sh。64 KiB 是 stdout/stderr 共用预算，超量继续 drain；timeout、暂停、取消或父管道 EOF 终止该进程组。输出不完整是失败，退出码不代表外部业务成功；不重放命令。
- shell/background 步骤不能生成主屏操作缓存；shell 还会使先前可见终态证明失效，不享受 phone-only 的省略交付核对快路径。

### 本机实际发现并修复

真实 Emulator 驱动探测发现：新 UiAutomation 连接先收到初始化，再收到 window/root；重新注册会更换 window 数字 id；启动动画会移动同一按钮的 bounds。原先单靠编译/纯策略测试看不出这些问题。已按上述身份/交付机制修复，测试不通过时没有替代为主屏点击。

另修：英语 password/短 secret view-id 的识别；secret 非 password 输入框之前可能导出用户填入的内容，现在前台/后台都只导出占位说明。OTP 使用词边界，不把 hotpot 误认成密码字段。

### 回归证据

- `.cache/melo-rebase/background-shell-check.log`：JVM、Lint、Debug、Release 通过（本机实际路径 `~/.cache/melo-rebase/`）。
- `background-selected-connected.log`：Emulator 52 个专项测试通过，涵盖 Binder 的普通 UID 拒绝、路由无主屏回退、owner 失效、释放失败收尾、列表收集，以及原前台/悬浮卡片/Chat 流程。
- `background-runtime-probe.log`：DEBUG APK + 固定无账号 fixture，在 shell UID 的 Emulator app_process 中执行同一 BackgroundDisplayRuntime；launch/tree、native click、ASCII/中文回读、指定 display 触摸、定向 scroll、长输入 submit-only、fresh screenshot、Back 和 display/task cleanup 通过，主屏任务与全局 focus 采样未变。不是生产自连 ADB backend，也不是 Shizuku 绑定验收。
- `background-shell-probe.log`：固定公开 fixture 命令，正常输出/退出、200 ms timeout、父管道 EOF 取消通过，验证进程组及 shell UID、无迟到输出。不是手机命令，也不替代 UserService 的真实授权验收。
- shared core：473 / 473。所有 native 探测只指定 emulator-5554；未连接、操作或安装用户手机，未请求真实模型。
- 快速档 `run-su1g8K`：3691 项，3649 pass、28 fail、13 skip。失败涉及 WSL 的桌面浏览器/PDF 路径、language 浏览器的 SQLite 启动，以及 `src/media/orchestratorAbort.test.js` 的时间预算断言（3474 ms > 2000 ms）；该文件未改，仍不把本轮门禁称全绿或擅自削弱断言。语法/文档链接/生成器预检通过，Android 已单独验证。
- 手动 Emulator 全套：188 项、6 个 failure；包括既有 importedExecutionEvidence、设置凭证行定位、语音 second recording，以及因遗漏媒体 fixture 和 taskEvaluationId 的 3 个失败。不能据此把它们全部认定为已排除的基线问题。已启动官方隔离 connected 脚本补齐 fixture/sync/report 参数，结果待其完成通知。
官方隔离结果（`background-official-connected.log`）：188 项，8 个报告为 failure，其中 6 个是未 opt-in 的真实模型/测速探测，实际失败为 importedExecutionEvidence 与 connectionEditorCredential。媒体/语音/task report 均通过。凭证行测试先等数据库就绪，但此时 LazyColumn 的新行可能不在 viewport，produceState 的凭证检查也未完成；调整为先滚到同一行、等待该行的凭证说明，再保留原断言，`background-credential-connected.log` 单项通过。产品的保存和凭证存储流程不改。测试修正后没有重跑全套，不声称新的全套绿灯；WebGL 失败沿用既有记录，不削弱渲染断言。

证据副本：`.tmp/android-background-shizuku-20261115/`。可重复 native 探测（仅 owned Emulator）：先用 `android/test-fixtures/background/build.py --sdk <SDK> --output <OUT>` 构建 fixture，再运行 `probe.py --sdk <SDK> --apk <app-debug.apk> --fixture <background-fixture.apk> --serial emulator-5554`。脚本先验证 emulator serial 和 qemu 属性，拒绝手机 serial。

### 尚未覆盖

真实 Shizuku provider/UserService 绑定、用户授权交互、Fold6 Android 17 / One UI、第三方 App 的多屏兼容性、真实模型决策均未验证。App 自身可能拒绝副屏或跳到主屏；host 不回退不代表能控制 App/OEM 的所有行为。Termux 和手机原生文件读写工具未在本阶段实现。

## 后台提示文案（用户同意，修改前边界）

请求 → RoutedDeviceExecutor 取最新观察中的目标标签 → BackgroundStepText 生成中文动作说明 → MeloAccessibilityService.prepareBackgroundStep → PhoneOverlay.status。步骤回执 → 同一说明和成功/未执行/未确认后缀 → PhoneOverlay.step 的内存最近步骤卡片。Shell 只显示“后台执行命令（Shizuku）”，完整命令仍只放单独确认卡，不放状态条/最近步骤。

只改展示，不改工具参数、权限、路由、确认和执行结果。输入与提交不取字段 value；目标标签去控制字符、打码卡号/身份证号并限长，秘密字段用通用说明。覆盖 formatter JVM 测试、宿主调用和悬浮窗；另一端没有消费此 Android UI 文案。取消继续传播，不以“未执行”伪造不明效果。

实现及验证：BackgroundStepText JVM 3 项；`background-status-check.log` 的 JVM/Lint/Debug/Release 通过；`background-status-connected.log` 9 项 Emulator 测试通过，包含实际状态条“正在后台点击「搜索」”与最近卡片的同一说明。测试 UI 调用在 Main dispatcher，和生产两条 Loop 的调用契约相同。没有操作或安装用户手机。

## 11-15 安装回执（用户随后明确要求）

`a638fecb` Debug APK 于 21:32 覆盖安装 Fold6（SM-F956B），install -r Success；base.apk hash 与本机一致（fc0dc8c6…），版本仍 0.10.13/37。此前“没有安装”描述的是开发测试阶段，不代表此回执之后的安装状态。

本机 `.tmp/fold6-background-status-install-20261115-2129/` 保存完整容器前/后备份，2,223 文件逐个 hash 与手机一致、两个数据库 quick_check ok；47 对话、171 消息、50 设备运行、2 连接的 ID 和默认连接不变，凭证文件逐字节保持。按原顺序恢复 Accessibility 启用列表并确认 Melo 绑定。

仅安装和只读校验，没有手机任务、命令或模型请求，没有开启后台/Shell、没有请求 Shizuku 授权；实际授权与 One UI 后台行为仍需用户后续验证。不推送。

## Fold6 自检失败诊断（修改前边界）

用户截图：Shizuku 已授权，self_check 返回 system_api_unavailable / IllegalStateException；probe 已成功，尚不能把异常归因于权限或某个隐藏接口。当前 catch 丢掉 stage/cause，且手机日志未记录具体异常。

修改链路：固定 self_check/probe → UID gate → 带 stage 的系统调用 → 异常包装 → 限长、去控制字符的异常 detail → BackgroundAccess 的 UI。只为没有用户输入的自检操作返回 detail；其他任务不输出任意 exception.message。新增诊断不改权限/flags/主屏行为，不掩盖失败，不重放动作。纯诊断格式由 JVM 测试验证；本机不能复现 Android 17 的实际 Shizuku Application context，后续仍需安装诊断版后按原流程取结果。

补充审计边界：DeviceAgentScreen 自检按钮 → BackgroundAccess.selfCheck（MutableStateFlow 状态、独立 UserService 绑定）→ exchange / BackgroundService.onTransact（UID gate、清除/恢复 Binder identity）→ execute（keyguard/power 与空屏创建/释放）→ Bundle → selfCheck UI；无持久化写入。系统资源 cleanup 保留首个异常，后续异常作为 suppressed；UserService 解绑失败附加到已有 UI 结果，不覆盖原诊断。覆盖 API 包装、资源释放、UI 结果消费；止于 Android framework 与 Shizuku 13.1.5 边界，真实 Application context 需真机验证。任务运行层仅沿用既有权限/调用契约，不新增 detail，不改 shared/iOS/desktop。

验证：Android JVM 330/330（新增诊断 5/5），Lint/Debug 通过；首个 `android.mjs check` 在 300 秒工具期限被终止，JVM 与 Lint/Debug 已完成，Release 未完成；单独补跑未完成的 assembleRelease，通过（2m25s），不是重跑失败测试。快速档 `run-sqJbEj` JS 12/12、文档链接通过，运行器跳过的 Android 阶段已由上述显式检查补齐。证据 `.tmp/android-background-shizuku-20261115/diagnostic/`，Debug APK SHA-256 `58ce4eae8fbd2e48166b1c348c20837d508b53e954ba40372e1c2609c9f7a9a0`。

未覆盖：实际 Shizuku UserService / Android17 与 UI 真机展示（未授权此次安装）；没有运行模型/手机任务，未跑全仓或新的 Emulator 集成，既有全量 JS/WebGL 红灯仍保留。不称根因修复。下一步须用户明确授权，完整备份校验后安装诊断版，只取一次空屏 self_check 的 stage/message 再定向修复。

## 诊断版安装回执（随后用户明确“安装”）

11-15 22:24 Fold6（SM-F956B，Android17）覆盖安装 `9cc216ce` Debug APK，版本仍0.10.13/37；install -r Success，安装前本机副本与手机base.apk完整SHA-256均为 `58ce4eae8fbd2e48166b1c348c20837d508b53e954ba40372e1c2609c9f7a9a0`。此前“未安装”属于开发阶段，此回执之后已安装。

私人 `.tmp/fold6-diagnostic-install-20261115-9cc216ce/` 保存前后完整容器，分别2,339文件与手机逐个hash一致、两个数据库quick_check正常；48对话173消息/50设备运行/2连接ID和默认连接不变，完整保存state的canonical hash及凭证文件保持。安装前停Melo以备份，安装后恢复原无障碍清单，总开关一致、Melo绑定；没有清数据或重设配置。

没有自动空屏自检、手机任务、Shell命令或模型请求，没有自动开启任何实验开关；待用户自行点一次建屏自检并提供完整诊断，不称根因修复或实际后台链路验收。没有推送，私人备份不入Git。

## ApplicationSharedMemory / keyguard 定向修复（修改前）

诊断版用户截图证据：stage=keyguard，UID=2000，Main Looper=true，cause=`ApplicationSharedMemory not initialized`。失败发生在取 KeyguardManager 或读它的状态，尚未到 VirtualDisplay；现有 stage 粒度不区分 constructor 与 query，不能据此声称 OEM 内部完整 stack 已确认。

源码核对：AOSP ApplicationSharedMemory.getInstance 缺少 process singleton 时抛同一异常；ActivityThread.ApplicationThread.bindApplication 从系统传来的 FD 初始化它；Shizuku-API UserService.create 使用 systemMain / makeApplication，没有正常 bindApplication 链路。dsh-Go PrivilegedDisplayCore 使用 shell context 的 KeyguardManager，没有找到 ApplicationSharedMemory 初始化补丁，不能伪称照搬它就解决。AOSP KeyguardManager.isKeyguardLocked 的实际状态来源是 IWindowManager.isKeyguardLocked；这里只需要这一项只读状态，无需构造含 LockPatternUtils/Trust/Notification 等依赖的完整 manager。

执行链路：DeviceAgentScreen 自检 → BackgroundAccess.selfCheck/exchange → BackgroundService.onTransact（原 UID gate 与 identity）→ BackgroundAvailability.allowed → BackgroundLockState.isLocked（ServiceManager.getService(window) → IWindowManager.Stub.asInterface → isKeyguardLocked）→ 原 PowerManager 检查 → 原空屏创建/释放或 BackgroundDisplayRuntime.execute。查询失败沿 BackgroundApiFailure → 原 Bundle → 自检 UI；任意异常不当作 unlocked。release 在 UID/协议 gate 后不依赖状态查询，确保锁屏或系统查询失败时仍可释放本任务资源。无额外持久化/共享状态、无原始 transaction 编号、无 dismiss/unlock/修改锁屏、无虚构共享内存、无系统 cache 全局禁用。

审计覆盖：service dispatch、read-only Binder 查询、Availability 与异常传播、既有 self-check UI；JVM 计数器验证锁屏/息屏/异常零执行、release 零查询。止于 Android framework Binder interface（OEM 实现不可从 AOSP 推断）；实际 Shizuku/Android17仍需要用户后续授权安装和一次自检。新修复不沿用先前安装授权，不操作真机。

补充测试边界：新增 Emulator-only、显式 opt-in 的 BackgroundShizukuFlowTest，从现有 BackgroundAccess.selfCheck 走真实授权/绑定/probe/空屏/释放/解绑两次，检查通过的 shell UID、服务结束、无新残留显示。没有模型/第三方App/主屏输入工具；只在自有 Emulator 安装官方 Shizuku fixture，真实手机不运行 instrumentation。不把直接 app_process 的历史探针冒称为 Shizuku 集成验证。

验证结果：JVM335/335（新增Availability5项）与Lint/Debug/Release通过；新增 instrumentation 编译通过。真实 Shizuku fixture 使用官方release资产 `shizuku-v13.6.0.r1086.2650830c-release.apk`（Manager UI的server version显示13.5），Emulator API36/shell UID2000，BackgroundShizukuFlowTest + BackgroundBinderFlowTest + BackgroundRoutingFlowTest 共9项通过，包括两次真实UserService启动、空屏创建/释放、解绑与无残留检查。首轮9项中1项在授权前置条件失败：pm grant旧API权限不等于Shizuku server授权；记录失败后通过Manager实际开启Melo授权并重建App连接，再运行通过，不是把产品失败当flaky重试。测试fixture Manager随后卸载，Emulator关闭。

快速档 `run-HI8mSp` JS12/12、文档通过；日志、失败首轮和成功授权轮均保存 `.tmp/android-background-shizuku-20261115/keyguard/`。Debug APK SHA-256 `14fa13b11082ab0c3f6ad0a59ff134830627d2672b7d8991ddc24499c3ecb392`。没有物理手机操作/安装/模型请求；API37/OneUI与用户现有Shizuku版本仍未验，不能称Fold6已修复，也不能称全仓GREEN。下一步等待用户新安装授权与一次空屏自检。

外部源码依据（读源码，不复制实现）：[AOSP KeyguardManager](https://raw.githubusercontent.com/aosp-mirror/platform_frameworks_base/master/core/java/android/app/KeyguardManager.java)、[ApplicationSharedMemory](https://raw.githubusercontent.com/aosp-mirror/platform_frameworks_base/master/core/java/com/android/internal/os/ApplicationSharedMemory.java)、[ActivityThread](https://raw.githubusercontent.com/aosp-mirror/platform_frameworks_base/master/core/java/android/app/ActivityThread.java)、[Shizuku UserService loader](https://raw.githubusercontent.com/RikkaApps/Shizuku-API/master/server-shared/src/main/java/rikka/shizuku/server/UserService.java)。OEM实际stack不在这些源文件中；采用相同Binder状态来源，不断言OEM缓存实现细节。

## keyguard 修复版安装回执（用户随后明确“覆盖啊”）

11-15 23:30 Fold6覆盖安装 `bbabc4d6` Debug APK，版本仍0.10.13/37；install -r Success，安装前本机副本与手机base.apk SHA-256均为 `14fa13b11082ab0c3f6ad0a59ff134830627d2672b7d8991ddc24499c3ecb392`。此前“未安装”指开发测试阶段，此回执之后已安装。

私人 `.tmp/fold6-keyguard-install-20261115-bbabc4d6/` 保存新一轮前后完整内部容器，分别2,339文件与手机逐个hash一致、两个数据库quick_check正常；48对话173消息/50设备运行/2连接ID、默认连接、完整保存state的canonical hash及凭证文件保持。原Accessibility清单/总开关一致、Melo绑定，没有清数据或重设配置。

未自动做self_check、未开启/关闭实验开关、未跑用户任务/Shell命令/模型、未推送。下一步用户一次建屏自检取实际API37结果；安装成功不等于Fold6后台功能验收。

## 验证边界

11-15 用户补充：人在外面，本轮不连接/操作/安装其手机。后续开发与本机验证照常推进。

## 第二阶段执行链路与审计边界（修改前）

Binder 固定请求 → BackgroundService（同一 app UID、同一 owner）→ BackgroundDisplayRuntime：create/launch → VirtualDisplay + ImageReader；observe/action → 短期 UiAutomation 注册 → 指定 display 的 application window → 截取节点及身份指纹 → 动作前重读同一个目标 → 对该 display 注入事件或 ACTION_SET_TEXT → 新观察 → Bundle receipt。

状态仅在独立进程内：一块显示屏、owner UUID、目标 package/UID、最近的 screenId/节点指纹。release 销毁显示屏和 ImageReader；任何输入只能来自最新屏幕的同一目标，不接受调用方指定 displayId。系统 API 出错不会改用主屏。连接断开由进程销毁收尾；不能证明清理完成就报 cleanup_failed。截图是读取结果，不充当完成证明；黑帧或树含秘密字段不提供截图。

覆盖：协议、用户授权、Binder 生命周期、目标身份、节点重新验证、输入 displayId、截图有界大小、UiAutomation 注销与资源释放。停止边界是 Android/Shizuku 的实际 API 回执。本机仅编译与无特权拒绝/纯策略测试；主屏未变化、Samsung 多屏行为、权限通道的实际执行仍需用户回到手机后验证。

## Shell 执行链路与审计边界（修改前）

模型 android_shell → host canonical shell step → 用户单独开启开关 + Shizuku 授权 → 独立 shell UserService probe 实际 UID → 原生卡片确认完整命令 → start → app_process helper 建新 session/process group → helper 等待单字节放行 → host 校验 /proc 的 PID/PPID/PGRP/session/UID → 放行 sh -c → 有界输出 → poll → 退出回执。

每个命令≤2048 UTF-8 bytes，100–60000 ms timeout、合计64 KiB stdout/stderr；不接受交互输入，默认关闭，每条命令都确认，不继承普通屏幕步骤授权。取消/timeout 杀本命令的独立进程组，取消不等于撤销；有意逃出 process group 的 daemon 不在保证范围内。控制平面只接受固定 probe/start/poll/cancel。屏幕服务与 shell 服务用不同的 Shizuku tag/process，shell 不在显示屏 Binder 里实现。用户人在外面，本轮不执行真实手机命令。

Shizuku 已安装不代表服务运行，也不代表 Melo 已获授权。用户必须自己启动和授权。任何阶段只有构建通过，不可宣称后台屏可用；Fold6 Android 17 的隐藏接口需要真机结果。失败不改用前台、不换通道、不重放已发动作。

本阶段证据：`~/.cache/melo-rebase/shizuku-jvm.log`（JVM），`shizuku-check.log`（JVM/Lint/Debug/Release），`shizuku-instrumentation-build.log`（Android 测试编译）；快速档 `.tmp/test-runs/run-4EWWLD/summary.json` 通过，Linux 自动门禁未执行的 Android 阶段已单独执行。`BackgroundBinderFlowTest` 只编译、未在设备运行。没有安装手机，没有请求模型。
