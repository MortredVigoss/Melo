# 静态桌宠复用现有语音入口

## 用户决定与方案（修改前）

用户最初要求语音悬浮按钮并授权做完一起安装，随后明确询问为何不复用桌宠、要求静态选项，再指出双击已经有语音。按最新方向：不加重复麦克风按钮/第二Service；只加桌宠静态显示开关，双击开始、单击结束发送、双击取消与长按菜单全部保留。安装包含c45d001f UI capabilities，安装前必须新一轮完整容器备份/逐文件校验，不改用户原动画/静态偏好，不自动录音/执行任务。

方案：同一个PetOverlayService按显示模式切换native ImageView与现有WebView播放器（9/10）。内置皮肤静态图由已有透明WebM的一帧提取，不发请求、不存新用户文件、不为某种皮肤写分支。冷启动静态时只临时创建播放器解码一帧，转为有界Bitmap后移除并destroy自己的WebView；不是仅pause视频冒称无播放器。用户自定义图片沿用既有ImageView。静态和动画是显示策略，不能改变录音/Chat权限或静默发送。

## 链路、状态、边界

PetSettingsScreen Switch → PetPreferences.update（新增staticDisplay，默认false保留旧配置）→ preferences.settings collector → PetOverlayService.applyPreferences → 渲染模式转换 → WebView player.freeze的固定桥事件/有界PNG → nativeBitmap/crop → 原ImageView布局/触摸 → 销毁播放器。关闭静态恢复现有播放器，原skin/customImage/anchor/size/language/speak/chatId保留。切换期间异步事件按token和当前偏好隔离；录音或任务执行期间UI不允许改显示模式，服务本身不取消任务。

语音链路不变：PetView.onDoubleTap → beginListening → PetVoiceActivity权限/while-in-use FGS交接 → recordVoice/PetDictation/SystemSpeechInput → submitVoice → PetChat/ChatEngine → 原phone_*与RoutedDeviceExecutor → 回执/气泡/TTS。共用一个Service/recognizer/对话，没有新增入口、后台默认规则或唤醒词。

覆盖：偏好持久化/默认值、设置入口、player bridge事件/取消清理、WebView与ImageView生命周期、静态尺寸与Fold布局、原手势/语音/模型mock/停止；原用户文件/credentials不迁移、不删除。止于Android WebView/ASR的厂商行为，实际语音准确率/电量未测不宣称省电百分比。静态主要去掉持续解码与动画，ASR/模型请求成本不变，也不保证与纯按钮内存完全相同。

测试：JVM默认值/显示策略；播放器脚本与Native静态冷启动/切换/无播放器、原双击语音取消/迟到回调/停止/发送、本地模型fixture。Android JVM/Lint/Debug/Release与快速档；授权安装前完整容器校验，安装后回读验证并恢复原Accessibility/桌宠启用状态，不自动开启静态或录音。
