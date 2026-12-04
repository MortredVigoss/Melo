# 桌宠语音与静态图片：实施计划

用户已批准[规格](../specs/2026-10-31-pet-voice-custom-image-design.md)。基线9c5eac2，媒体功能已装Fold6。本任务不改共享Agent Loop、连接或凭证，不推送。

1. 先加纯Session一次性提交/取消与Run绑定选择器，覆盖重复/迟到回调和已快速完成Run；前端不丢识别后的新请求。
2. 按用户最新要求取消Dialog UI：PetVoiceActivity仅在手势后做权限/前台Mic FGS交接并立即finish，PetOverlayService接系统SpeechRecognizer与Fixture；气泡显示录音状态，单击结束/双击取消/长按停止，仍复用ChatEngine。
3. 加有界本地图片导入与设置预览/应用/恢复；PetPreferences只存私有图片ID与独立尺寸，Overlay静态渲染保留手势，切换不重启助手。
4. 修正录音/动画/拖动竞争，Fold/屏幕变化约束位置；保留已有内置皮肤与朗读行为。
5. 构建与JVM后，在自有API36 Emulator测试真实窗口/触摸/语音Fixture到已注册phone_action，再测试取消/重复/快速完成及图片导入、重启和恢复；不称Fixture等于真实ASR。
6. 最终完整本任务范围快速档；记录既有失败/Swift跳过。0.10.10 APK复制本地，手机可用时保留数据覆盖安装，实机界面与权限/识别启动分层核对；测试后恢复临时设置。

私人Trace/录音/图片不加入提交或额外发送；识别文本按用户命令正常进入已有模型服务。未经真实麦克风、音乐播放或后台验证，不宣称相应成功。
