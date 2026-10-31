# 播放完成判定与连续听写修复（0.10.12）

状态：实现与Fold6保留数据安装完成，未推送。基于033504d；用户明确授权修复播放后验过久，保留同一ChatEngine/共享Core/任务授权/Cache。原始DB与匹配Trace仅Windows work/playback-check-20261031，不提交或外发。

## 已定位

真实任务58.789秒，设备finish约21.4秒后又花37.4秒；8次模型调用48.664秒，其中两次Goal Check18.709秒。Native只核对视频标题便终止，根Goal Check随后发现缺少播放证据、补tap被DEVICE_TASK_FINISHED拒绝。记录没有播放控件证据，不能用用户听见播放反向伪造Native证据。

## 修复边界

- Native finish提交待根Loop接受的子目标证据；成功finish不再封死后续纠偏，根Loop接受后才结束Lease/落终态。明确拒绝、撤权、取消与关闭仍停止；已成功独立动作/Checkpoint Cache保留，整任务Cache延后接受，播放终态不发布成仅验证标题的脚本。
- Shared Core提供mediaGoal与原生media.playing证据的完整目标判定，Node/Swift/Android同源；只对明确简单播放且标题/作者匹配、实际成功执行的原生证据免额外LLM评审。复杂目标/未解析ASR别名继续语义检查，不把一个成功子目标当全任务成功。播放证据放在长UI输出之前，避免截断。
- Native优先读取当前任务目标App的MediaSession元数据与PLAYING状态；没有现成授权时不索取MEDIA_CONTENT_CONTROL或Notification Listener权限。仅任务期间、只处理目标App的媒体通知Token，不保留通知文本；拿不到则使用当前UI的明确播放器控件，冲突/广告/暂停/只有标题均不算播放证据。未取得证据时Session可继续，可按需截图定位播放器，不重新打开已成功链接。
- Goal Check界面记录真实开始与耗时；简单已验证播放显示复用证据，不伪装成又进行了一轮模型检查。

Android官方：[Accessibility通知事件](https://developer.android.com/reference/android/view/accessibility/AccessibilityEvent)、[MediaController Token](https://developer.android.com/reference/android/media/session/MediaController)。系统或App若不暴露Token/播放控件，保持unknown并走有限纠偏，不声称无条件读取任意App播放状态。

## 桌宠连续听写

用户补充：说话中被自动截断、识别准确率差。原代码将系统ASR单段final直接发送，并有30秒整段硬超时；现分开用户听写与provider session，provider分段final/静音超时仅保留文字后续听，用户单击结束后只提交一次，双击取消。Generation隔离旧/重复回调，不弹录音面板。90秒无实际语音活动才暂停释放Mic且保留草稿；启动/手动结束有有界等待，失败不自动发送或丢掉草稿，长按可继续。

明确传识别语言/partial/segmented session提示；支持这些Extra的系统服务可采用更长静音分段和已安装App名称bias，服务可忽略hint。设置页显示系统引擎与语言入口；没有换成新的ASR模型，没有将原始录音或私有Trace发送给LLM。音频仍由用户系统ASR处理，可能按其设置使用网络，不能声称所有系统识别离线。手机曾断开ADB，后来重新连上；只读确认实机Google Speech Services、系统zh-Hans-CN、桌宠跟随系统。准确率与Samsung真实识别仍待实机样本，不以注入文字Fixture当人声识别质量。

## 验证

Shared Core 254/254（根目录246、媒体链接8），JVM217/217、Debug与AndroidTest构建通过；Emulator真实平台MediaSession/Accessibility+生产Chat两项通过：已播放3次主模型/0次GoalReview、未播放先拒绝finish再同Session纠偏5次主模型/0次GoalReview。Fixture无音频且使用交替通知ID产生真实新通知事件；静音update不能保证重发旧Token，真实App若任务开始前已发通知仍可能unknown，不能冒充B站实测。桌宠Native11/11通过（116.697秒）：真实Overlay/触摸+注入ASR，跨32秒仍听、多段/静音续听只发送一条、失败保留并继续录音、重复旧回调、单击结束/双击取消、工具执行与下一条Cache命中、静态图/折展尺寸/旧动画交互。首轮两项因UiAutomation的Window动画Barrier把35ms触摸变成长按失败；采用已有旧Pet测试相同非Barrier注入方式并区分双击后的新单击，保持全部行为断言，完整11项再跑通过，原日志保留。通用原生回归另25/25（Chat8、Cache17）；媒体链接3/3补装独立owned fixture后通过，首轮缺少fixture的3项失败保留；无真实模型请求。合计Native41/41。证据均在.tmp/playback-fix-20261031/，不发布本地私有Trace。所有夹具不连接用户模型，不读取私人Trace到模型，不以Fixture当真实音乐播放。保留基线两项桌面私有素材缺失；本机Linux不宣称macOS/Swift验收。

## 最终Gate与安装

- 相同完整任务文件范围test:plan/npm test，run-6mwwom：语法/文档/生成器/Renderer预检通过；Android JVM/Lint/Debug/Release/R8全部通过（351.99秒）。JS 4649通过、3失败、15跳过，未出现超时隔离复测，不称全仓GREEN。
- 两项winter-pack缺失桌面私有原素材为既有环境限制；另一项mobile-sync/http.test.js的Desktop服务启动在memory/store.js:152 / iterateMemoryRecords中ERR_SQLITE_ERROR（SQL logic error）退出，测试仅保留stderr尾部，具体SQL原因尚未确定。本轮未修改这些模块；保留真实失败、不孤立重跑掩盖，不把它认定为已解决或确定的环境问题。JS中断后独立执行计划内设置Browser通过（errors=[]）；Swift在Linux明确跳过，未声称macOS/JavaScriptCore验收。
- 已覆盖安装Fold6 0.10.12（36），未卸载/清数据/更换签名。APK SHA256：140ae31841606e849c848f3ac67f8f17ac1c2b59c23c208a2ca2552ce7c4bc63；签名SHA256沿用da629e0685cca1745c5ffe6aa80cbc8c07f1e7b5cbe4fc5a82644fc72721d212，安装后base.apk SHA相同。
- 先本机备份，后回读DB quick_check=ok；原41对话/144消息、Settings/Runs/设备Runs/Scripts/Agent/Project/Knowledge逐字段保持，5份原SharedPreferences（含凭证密文）逐字节保持。没有向模型发送私人Trace/录音，没有真实模型请求，没有新建测试事项。
- Shell直启私有Pet Service被拒（255），未放宽exported或权限；随后正常启动MainActivity恢复既有已启用桌宠，通过原task ID返回原页面。Pet FGS=true、Accessibility Bound=true/无Crash，通知事件mask包含新类型。未修改亮屏偏好，未实机录音或重放用户媒体任务；人声ASR准确率、真实B站播放性能仍待实机样本，不能从Fixture推断。
- 安装备份/回读与状态仅Windows work/playback-check-20261031/install-0.10.12；构建/本地Fixture证据仅.tmp/playback-fix-20261031和run-6mwwom。APK已导出Windows artifacts/Melo-0.10.12-debug.apk，所有原始私人DB/Trace不进Git或发布。
