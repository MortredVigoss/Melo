# 桌宠语音与自定义形象：实施记录

## 当前交付目标：0.10.11（35），桌面直接说话

用户在0.10.10实机试用后明确要求取消录音面板，恢复双击后直接在桌面说话。现已实现：只显示桌宠气泡，录音时单击结束/双击取消，长按可结束/取消录音或停止正在执行的任务。短生命周期Activity只做用户手势后的权限/Mic FGS交接并立即finish，无Dialog内容、无Dim/触摸拦截；Service持有Recognizer，Mic类型启动失败明确停止，不吞异常继续。单次Session/同一ChatEngine/Cache及静态图片保持。新版本JVM210/210、Debug/AndroidTest构建通过；API36 Native9/9通过（native-no-panel.log，51.902秒），包括原App Tree仍可读取/无录音Dialog、单击结束/双击取消、迟到重复回调、停止后重录、主Loop工具与action Cache重放、两种尺寸、旧动画拖动/双击/皮肤回归。0.10.11已保留数据覆盖安装Fold6，真实ASR在Samsung Launcher上启动：截图只有桌宠气泡“我在听…/单击结束·双击取消”，无面板/Dim；录音时topResumedActivity仍为Launcher，权限交接Activity已结束。Mic AppOps running，双击取消后Mic释放、FGS类型回到specialUse。41对话/133消息、完整Chats/Runs/Settings/凭证密文逐项不变，桌宠原启用状态保留、临时亮屏设置恢复，Accessibility Bound=true。该实测未发实际语音命令，不宣称已验证真实人声识别文字/音乐播放。私人备份/截图只在Windows work/pet-voice-20261031/no-panel。

APK SHA256：aff350cfbac9892acc8b269dd62fc4dc6083fd46213b128a1e65d12670739baf。同证书覆盖安装。

快速档run-XTQrM3已完成Android JVM/Lint/Debug/Release/R8（192.04秒），均通过，JVM210/210。JS4644通过/2失败/15跳过，失败均为既有desktop-pet winter私有素材缺失；没有隔离复测或重试到绿。Gate在JS处按规则停止；独立补执行计划中剩余Browser通过，Swift在Linux明确跳过，不能称完整Gate或macOS GREEN。以下0.10.10保留为历史证据。

## 0.10.10 历史验收


用户已批准[设计](specs/2026-10-31-pet-voice-custom-image-design.md)，[计划](plans/2026-10-31-pet-voice-custom-image.md)。0.10.9媒体功能已由9c5eac2本地提交并安装，本任务基于其继续，0.10.10（34）曾完成下列分层验收并保留数据安装Fold6，随后被无面板版替代；该历史版本未单独执行完整Gate。

已接轻量语音Activity、一次性Session、持久Run关联与既有ChatEngine；录音由可见Activity拥有，该历史版本Overlay Service只声明specialUse，录音由面板Activity持有；当前版本已按上述新要求改动。独立Voice Task/透明Dialog用于保留原App背景。系统ASR可联网，不宣称全部离线；原始录音不落盘。

已接系统Picker、有界Decoder、私有PNG副本、预览/应用/恢复和静态ImageView；不更改同步协议，头像不作为独立素材上传。沿用用户授权的设备截图边界。

首轮JVM210/210、Debug/AndroidTest构建通过。Native图片透明像素/坏图/Preferences重载/Overlay重启与恢复内置1项通过；两个语音用例在录音前未收到触摸，截图证明被System UI ANR全局模态窗拦截。日志和截图留本地.tmp/pet-voice-20261031；不能把这一轮称为语音通过。已关闭仅本任务的Emulator，重启干净实例并降低无关NeuralScene负载后继续复测。没有删/弱化原断言。

自有API36 Emulator的新增Native 6/6已通过（native-final-v9.log）：主ChatEngine注册phone_action打开系统Settings并finish；下一条语音调用已发布action Cache，phone_workflow重放且子流程ModelRequests=0；取消/迟到重复回调、停止后重录、静态图片边界与透明像素/恢复、1080×2400及1856×2160触摸与位置均覆盖。语音结果由Fixture注入，不能称真实ASR通过。中途发现测试Fixture使用了错误的workflow参数，Core正确拒绝；已按生产workflow_id/revision/parameters契约修正，未放宽Core校验。

旧动画测试发现自身手势注入的PointerCoords接收者遮蔽参数、失败后未抬手导致下一次DOWN被拒，及Snap异步断言时序；均修正测试输入与等待，未删原断言。最终native-legacy-edge-wait.log 2/2过。系统Photo Picker真实交互通过：只用自有透明PNG Fixture，选择→预览→取消保持内置；再选→应用，真实Overlay与设置预览均显示，私有PNG已写入；删除图库原Fixture/冷启动后仍能恢复预览，并经UI恢复内置。PNG/JPEG/WebP解码与有界缩放由Native覆盖。测试图库文件已删除；不读取用户照片。

旧测试额外暴露Emulator注入每个事件前的动画同步屏障，会把DOWN/UP拉长为Long Press；测试专用平台注入使用不等待动画的重载，生产不调用隐藏API。并关闭该手势Fixture的随机自动动作、在动画结束后采样Bounds、等待UP处理完成后的Snap，保留所有原行为断言。Fold6已保留数据覆盖安装0.10.10（34），同一Debug证书。实机连续两次双击成功打开语音Activity，截图独立核对“我在听…”/“说完了”与系统Mic绿点；Mic AppOps为running，取消后不再running。一次静默识别返回NO_MATCH可重新开始。没有输入实际命令，不把这层验收称为真实ASR识别文字/音乐播放已通过。原41对话/133消息、完整Chats/Runs/Settings及凭证密文字节保持；临时屏幕设置/原桌宠关闭状态恢复，Accessibility Bound=true/Crashed空。备份和截图仅Windows work/pet-voice-20261031本地。

APK SHA256：d04486f465961e1d6ba6c5327b1944e95d34fe1701b5557719e83ed0f2bbff82；签名SHA256：da629e0685cca1745c5ffe6aa80cbc8c07f1e7b5cbe4fc5a82644fc72721d212。私人Trace与测试数据仅本地，不推送或发布。
