# 静态桌宠复用现有语音入口

## 用户决定与方案（修改前）

用户最初要求语音悬浮按钮并授权做完一起安装，随后明确询问为何不复用桌宠、要求静态选项，再指出双击已经有语音。按最新方向：不加重复麦克风按钮/第二Service；只加桌宠静态显示开关，双击开始、单击结束发送、双击取消与长按菜单全部保留。安装包含c45d001f UI capabilities，安装前必须新一轮完整容器备份/逐文件校验，不改用户原动画/静态偏好，不自动录音/执行任务。

方案：同一个PetOverlayService按显示模式切换native ImageView与现有WebView播放器（9/10）。内置皮肤静态图由已有透明WebM的一帧提取，不发请求、不存新用户文件、不为某种皮肤写分支。冷启动静态时只临时创建播放器解码一帧，转为有界Bitmap后移除并destroy自己的WebView；不是仅pause视频冒称无播放器。用户自定义图片沿用既有ImageView。静态和动画是显示策略，不能改变录音/Chat权限或静默发送。

## 链路、状态、边界

PetSettingsScreen Switch → PetPreferences.update（新增staticDisplay，默认false保留旧配置）→ preferences.settings collector → PetOverlayService.applyPreferences → 渲染模式转换 → WebView player.freeze的固定桥事件/有界PNG → nativeBitmap/crop → 原ImageView布局/触摸 → 销毁播放器。关闭静态恢复现有播放器，原skin/customImage/anchor/size/language/speak/chatId保留。切换期间异步事件按token和当前偏好隔离；录音或任务执行期间UI不允许改显示模式，服务本身不取消任务。

语音链路不变：PetView.onDoubleTap → beginListening → PetVoiceActivity权限/while-in-use FGS交接 → recordVoice/PetDictation/SystemSpeechInput → submitVoice → PetChat/ChatEngine → 原phone_*与RoutedDeviceExecutor → 回执/气泡/TTS。共用一个Service/recognizer/对话，没有新增入口、后台默认规则或唤醒词。

覆盖：偏好持久化/默认值、设置入口、player bridge事件/取消清理、WebView与ImageView生命周期、静态尺寸与Fold布局、原手势/语音/模型mock/停止；原用户文件/credentials不迁移、不删除。止于Android WebView/ASR的厂商行为，实际语音准确率/电量未测不宣称省电百分比。静态主要去掉持续解码与动画，ASR/模型请求成本不变，也不保证与纯按钮内存完全相同。

测试：JVM默认值/显示策略；播放器脚本与Native静态冷启动/切换/无播放器、原双击语音取消/迟到回调/停止/发送、本地模型fixture。Android JVM/Lint/Debug/Release与快速档；授权安装前完整容器校验，安装后回读验证并恢复原Accessibility/桌宠启用状态，不自动开启静态或录音。

## 实现与检查

先以byte-for-byte port抽取原WebView初始化体（9aba77a6），JVM与快速档通过，再添加静态策略。staticDisplay默认false，独立于autoActions/skin/customImage/language/speak/chatId；自定义图片继续优先。静态内置帧按当前皮肤idle clip提取、按其真实body box裁切，由原ImageView显示；销毁自己的WebView播放器。切回动画重建播放器，原单Service/ASR/PetDictation/ChatEngine语音和手势不变，没有新增麦克风按钮。

真实冷启动测试发现file://视频导致canvas tainted，先前从自定义图片切换的状态不足以证明新帧到位；保留失败后改为AndroidX WebViewAssetLoader的本机同源HTTPS origin，file/content权限仍关闭，未匹配资源404、禁止外部导航，没有扩大本地访问权限或发网络请求。开始静态转换时清除旧完成标记，token隔离旧回调。另一次精确全屏composited截图断言把透明区域底层App的1级颜色变化误当动画；改为Main线程读取实际可见ImageView drawable的有界像素hash，仍严格断言不变、无播放器与无录音/模型，不跳过测试。

最终JVM344/344（新策略3项）无失败/跳过；Lint/Debug/Release/R8和AndroidTest编译通过。Native30/30：桌宠/语音11（含静态冷启动、duck/winter/fish切换、drawable恒定、无WebView、静态时原开始/结束/取消手势、原custom图片/迟到识别/真实ChatEngine mock/停止等）、PhoneSteps12、BackgroundRouting7。原有语音测试先前单轮10项通过不能替代新增冷启动验证，以最终轮为准。日志（含两次真实失败与修正后结果）保存 `.tmp/android-pet-static-20261116/`。

第一快速档run-Pti4Vy JS12/12，Android由显式Gradle与Native执行补齐；未跑全仓完整Gate，不掩盖既有全量JS/WebGL问题。APK包含c45d001f通用UI capability改动，Debug SHA-256 `1c3cde1c34bbbe8aaf8c8aa4f314421069988e66fc9f7e0570f72713a922bb14`。未请求新的真实模型/真人录音，ASR准确率、电量/RSS与Fold6静态画面尚未测；不能声称资源与纯按钮完全相同。

## 用户授权安装回执

11-16 01:10 Fold6（SM-F956B / Android17）覆盖安装372f94ef Debug APK，包含c45d001f UI capability；版本仍0.10.13/37。install -r Success，手机base.apk与已测试本机副本完整SHA-256一致（见上）。安装前重新备份完整内部容器，私人 `.tmp/fold6-pet-static-install-20261116-372f94ef/` 前后各2,394文件均与手机逐个hash一致，两个数据库quick_check正常；49对话175消息/50设备运行/2连接ID、默认连接、完整保存state及凭证文件不变。

pet.xml（包含启用状态/动画/大小/位置/语言等）、melo.background.xml与melo.shell.xml逐字节不变，没有自动切换静态或增加麦克风按钮。原Accessibility列表/总开关保持、Melo绑定；主屏仍原小红书窗口（同window token），没有为了验收启动Melo或其他App。停Melo作备份会停桌宠，未为了恢复桌宠擅自切主屏；下一次用户打开Melo，既有MainActivity启动逻辑会按原enabled偏好恢复桌宠。没有真人录音/自动自检/用户任务/模型请求/推送；安装不等于Fold6静态效果或新版模型速度验收。
