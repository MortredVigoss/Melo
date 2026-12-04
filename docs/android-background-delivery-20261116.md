# Background task delivery lifecycle

## 基准、问题与决定（修改前）

基准df7f420d；用户授权继续修复，不授权重跑导航、自动切屏、新安装或推送。私人trace在 `.tmp/fold6-navigation-inspect-20261116/`，校验全部148个事件的artifact hash：后台页面确实点击了开始且显示持续操作状态；finish在临时display12上校验成功，随后session.close→executor.close→release会销毁副屏内容。目前未见该副屏或进程，不能从trace证明Google Maps服务本身何时停止，不能把AOSP生命周期推测冒充OEM全stack。

通用修复方案：任务步骤完成与结果交付分开。仅取回信息的read_result可在临时副屏结束；需要App状态/持续操作的app_state不得在那里报achieved，必须由用户明确确认，将同一task移到主屏并重新核验。未声明delivery的后台achieved拒绝。复用phone_open(background=false)作为明确转移入口，保持canonical action=open_app；不是重新launch/replay。后台常驻lease涉及新的资源寿命/控制产品决定，本阶段不偷偷加。dsh-Go PrivilegedDisplayCore仍是task-owned临时display且未见reparent实现，BackgroundControl另有keep机制；不声称本修复抄自dsh-Go，只参考其scope/cleanup边界并独立实现。

## 执行链路与审计边界

- 模型入口：PhoneTools.specs/GUIDE → canonical → shared phone_action schema（additive delivery=read_result|app_state，仅finish）→ DeviceTools.validate → DeviceActionSession或DeviceTaskLoop → DeviceCompletion.verify：临时后台完成只接受read_result，其他返回background_delivery_required，不能产生native completion/verified whole-task script。一次失败finish清除旧verifiedSubgoal，避免用checkpoint或旧finish掩盖本次失败。
- 交付：模型明确phone_open(app=当前后台App,background=false) → RoutedDeviceExecutor检查已选owner/package/screen → 原confirmStep卡（必需，主屏会切换）→ 确认后重查task/权限/开关/新screen/cancellation → BackgroundLink固定deliver op → BackgroundService UID/协议/锁屏 → BackgroundDisplayRuntime检查owner、screen、目标UID、唯一root/leaf task → IActivityTaskManager.moveRootTaskToDisplay(owned root, display0)一次 → setFocusedTask(同leaf)一次 → 核对同task/UID/package/display0与focus → 回执 → release空后台屏/解绑 → foreground.observe → 核对原App → 返回新primary screen与foreground delivery marker → 原finish再核验。
- 失败边界：user拒绝/取消/撤权/屏幕变化在dispatch前零转移；转移尝试后未知结果不重试、不重新launch、不移动无关task。部分转移后cleanup只释放原副屏，不remove主屏task；未观察成功不能称完成。与main screen reading/handoff的既有显式释放区别在guide中说明，不能用释放再打开伪造continuity。
- 状态与权限：additive Android observation lifecycle字段、finish delivery参数进入共享schema/生成Core；不改同步v1形状或用户配置，不保存私人地址或新常驻资源。BackgroundProtocol revision更新，旧UserService拒绝新op不重放。scope/UID/目标UID/user/display0固定，调用方不能传任意task或display。
- 停止条件：追踪到真实Android Binder接口、foreground Accessibility观察、原shared completion policy与持久化run结果。转移用于操作交付，不保证OEM不重建Activity或第三方App业务状态不变化；必须观察后再确认。未验证平台不得称可用；不运行物理手机任务/模型。

## 测试计划

纯测试验证后台read_result、app_state、遗漏delivery/无旧proof复用，以及前台兼容；typed/shared schema一致（生成Core/conformance），不包含Maps/导航关键词路由。host测试原生确认拒绝/取消/撤权零deliver、成功先transfer再release再observe、失败不launch/不重放、旧screen/错App拒绝。shell-UID Emulator固定fixture验证同task与counter/input状态跨display保留、释放后仍可见且主屏task不被remove；拒绝/未知结果路径用计数器证明无多发动作。真实Shizuku/OEM的交付仍需后续授权验收，不把直接app_process冒称Shizuku绑定测试。

## 实现与验证

实现沿上述链路：delivery两种通用语义、后台生命周期提示、同task交付与新的主屏观察；原生卡每次确认主屏会切换，后续暂停/插话/撤权/取消/新screen均可在发出转移前停止。只支持原任务选择display0，非主屏任务在确认/转移前拒绝，不能把目标改成任意display。尝试结果不明或cleanup失败封锁reparent和重新launch；不会移动无关root，也不删除已经转到主屏的task。没有常驻副屏/keep策略、没有Maps/导航关键词特判。模型根据用户目标声明read_result或app_state，host检查可交付性；不声称无需语义判断就能识别任何持续任务。

新测试暴露并修复了两处相关Read/Delivery边界：BackgroundTree readiness原来拿到root立即recycle，capture再拿一次可能遇到Focus Race；现在保留同一个已交付root再capture，不重放动作。转移在ActivityTaskManager确认后，主屏Accessibility窗口可能尚未到达；复用有界只读settleLaunch等待而非再次转移/launch，未观察成功仍是applied但未完成。

最终：Android JVM347/347、Lint/Debug/Release/R8、AndroidTest编译通过；Shared Core474/474（新增schema1项）与26项定向Core/媒体契约通过，生成shared/agent/dist与iOS AgentCore同源并verify。Emulator Native37/37（routing12、Binder2、PhoneSteps12、PetVoice11），另真实Shizuku UserService2/2：一项直接生产BackgroundLink/Binder验证原counter/input在release/解绑后仍在同task主屏，一项通过RoutedDeviceExecutor和生产Accessibility验证新主屏页面。Native consent fixture注入明确批准（owned Emulator only），用户卡判定/拒绝/撤权/取消用既有控制面和host计数器覆盖；没有用fixture批准绕过生产确认。新增转移执行中撤权case证明release仍执行但新主屏读取次数=0；poll/读取前也复核当前授权，已发生转移不回滚。

真实Shizuku测试使用官方13.6.0 release资产（UI server显示13.5），API36/shell UID2000。instrumentation fixture需从关闭Accessibility的冷App进程启动，使用测试端--no-hidden-api-checks释放它自己的临时UiAutomation，然后再跑UserService Tree；这些开关只用于Emulator的test APK，不用于生产或Fold6。初轮fixture服务未绑定/隐藏test helper不可见的失败均保留；期间真实主屏观察未到达的失败促成上述settle修复，不作为flaky重试掩盖。固定fixture的onSaveInstanceState/input view id用于验证跨display可能发生的Activity重建后原状态保留，不伪称Android不会重建Activity。

shell-UID app_process runtime probe通过原启动/树/点击/ASCII中文/输入回读/滚动/长输入提交/截图/Back/释放，以及新owner拒绝/同task转移/释放后counter和输入仍在/重复转移零重发；Shell helper原输出/timeout/EOF取消亦通过。其后host补转移中撤权的读取守卫，后台runtime未改；最新完整37项Native与2项Shizuku已再验证。日志与早期失败均在 `.tmp/android-background-delivery-20261116/`，最终Debug APK SHA-256 `7bc9c0e9778d68c90588fa5727cc823fb994b9522fecce5bfc792efebc3da91f`。

扩大快速档run-vCv74e选411/618个JS文件：3692测试，3651通过、27失败、1取消、13跳过；失败摘要集中于浏览器launch/页面关闭、PDF/from_spec和galaxy背景断言，与本次未改的桌面/测试环境边界相关，但没有逐个新baseline对比，**不称全部已证明既有失败或全仓GREEN**。语法/文档/生成器预检通过。Linux运行器未执行Android/Swift：Android由上述显式验证补齐，Swift/macOS仍未执行。

未覆盖：Fold6 API37/OneUI与实际Google Maps转移、真人/真实模型语义选择、长期持续运行或OEM后台策略。当前没有新安装/手机任务/模型请求/推送；并未恢复用户那次已经释放的导航，也不会重放其操作。若用户坚持主屏不变，则明确needs_user/blocked；本版不支持任务结束后继续常驻副屏。真机需新安装授权和新的用户任务验收。

## 用户授权安装回执（随后“帮我安装”）

11-16 02:39 Fold6（SM-F956B，Android17）覆盖a18b23d6 Debug APK，install-r Success，版本仍0.10.13/37；base.apk完整SHA-256与已测试本机构建一致 `7bc9c0e9778d68c90588fa5727cc823fb994b9522fecce5bfc792efebc3da91f`。备份/校验按用户要求转后台，收到成功通知后才安装；此前“未安装”属于开发阶段，本回执之后已安装。

私人 `.tmp/fold6-delivery-install-20261116-a18b23d6/` 保存前后完整内部容器，各2,621文件与手机逐个hash一致、两个数据库quick_check正常；49对话181消息/50设备运行/2连接ID和默认连接、完整保存state的canonical hash及凭证文件保持，pet.xml/melo.background.xml/melo.shell.xml逐字节不变。原Accessibility清单与总开关保持，Melo已绑定。

主屏仍同一OpenCode窗口（window token一致），未启动Melo或其他App、未自动导航/交接转移/自检/录音/模型请求，未改实验开关。停Melo作备份会停桌宠，等用户下次打开Melo按原enabled恢复；未为了恢复桌宠擅自切主屏。实际Maps/API37交付仍待用户新任务验收，安装不代表已经恢复之前那次导航。没有推送，私人备份不入Git。
