# Android 桌宠语音指令与自定义静态形象

日期：2026-10-31。状态：用户已明确批准推荐方案 A（轻量录音 Activity + 同一 ChatEngine + 自定义静态图片），开始实现。用户已选择本机 PNG/JPG/WebP 静态图片、透明背景、预览及恢复默认。

## 目标与现状

用户希望双击悬浮桌宠说“打开汽水音乐”等指令，识别后由既有助手执行，同时能替换自己的桌宠图片。继续复用现有 ChatEngine、Shared Core、Tool/Skill/Cache/Trace，不加入专用音乐脚本、额外 Agent 或额外模型凭证。

现有 PetOverlayService 已有 onDoubleTap/beginListening/ask，使用 SystemSpeechInput，结果进入专用 PetChat，再调用 app.engine.send；Conversation 默认已开启手机工具。不能把用户的故障归因于没有双击回调或没有接入 ChatEngine。

本次源码核对发现需要覆盖的缺口，而非已确认的实机根因：麦克风 Foreground Service 启动失败被降级吞掉后仍启动识别；识别会话没有 Session ID/显式结束取消；没有保证快速完成的 Run 仍能被桌宠观察到；拖动/动画边界可能影响双击；目前只能选择内置 WebM 动画皮肤。

## 语音方案选择

推荐 A：双击显示轻量录音 Activity，仅覆盖小面板。Activity 持有可见的录音生命周期与权限；结束后调用原有 ChatEngine，并关闭录音面板，悬浮气泡展示执行状态。避免完全依赖后台 Overlay Service 升级麦克风类型。一次说话属于一次 User Turn，普通“打开音乐”不追加应用内确认。

备选 B：继续直接在 Overlay Service 录音。改动较少、视觉打扰最小，但仍需处理后台 while-in-use Microphone 的系统限制与明确失败恢复。

备选 C：双击进入完整 Melo Chat 页面录音。可以复用整页交互，但会明显打断原先 App，故不推荐。

Android 官方说明：有可见 Overlay 的后台 FGS 豁免和 Microphone while-in-use 限制是两个检查，不能用 SYSTEM_ALERT_WINDOW 替代全部麦克风条件。参考 [FGS 限制](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)、[系统 SpeechRecognizer](https://developer.android.com/reference/android/speech/SpeechRecognizer)。本机当前实机是 Android17/API37、OneUI9；Android16/API36 Emulator 也须验证。

## 推荐交互及职责

- 双击空闲桌宠打开录音面板，显示“正在听”、实时识别文本、“说完了”和“取消”。系统检测语音结束时也自动完成；取消或空结果不发消息，不执行工具。原始录音不由 Melo 落盘。
- 识别成功后，先结束录音，再把文本自动发送到专用“桌宠”对话。沿用默认模型连接与完整授权目录；音乐、App 打开、网页检索等由同一个 Loop 决定。桌宠对话可在主 Chat 查看执行记录。
- 每次录音有唯一 Session ID；结束、取消、销毁后，迟到的 Partial/Result/Error 均不能再次发送或污染后一次录音。录音失败显示实际原因与重试入口，不默默假装正在录音。
- 执行过程中双击显示当前状态及停止入口，不并发重发同一请求。停止走既有 ChatEngine.cancel；完成/失败/取消后都能重新接收新语音。Run 观察必须关联本次发送前后的持久 Run，不能只等一个可能已消失的临时 runtime.turns 条目。
- 单击保留原有互动/停止朗读，拖动保留移动与贴边，长按保留菜单。识别触摸时防止动画换片改变接触区域；Fold6 折叠/展开后重新约束可见位置，不沿用另一块屏幕的绝对坐标。
- 沿用系统语音识别和现有朗读开关；不引入新的 ASR 账号。系统服务是否联网由系统识别 Provider 决定，不声称全部离线。没有识别服务或未授权时显示可操作的错误。

## 自定义图片

- 在“系统 → 桌宠 → 形象”增加选择图片、预览、应用及恢复内置形象。使用系统 Picker，只读取用户选择的文件；不要求整库照片权限。
- 支持可真实解码的静态 PNG/JPEG/WebP，保留 Alpha、保持比例，不强制圆形裁切。GIF、动画 WebP 和整套动画皮肤导入不属于本期。
- 读取上限16MiB、输入上限40MP，后台解码并将最长边缩到1024px以内，再保存到 App 私有目录。拒绝损坏、过大或完全透明而不可见的图片；失败保留原形象。取消预览不更换现用图片。
- 自定义形象显示宽度默认80dp，可调48–160dp，保留现有动画皮肤的独立尺寸设置。本地副本独立于临时 Picker URI，重启后仍能显示。自定义模式使用静态 ImageView、保留拖动/双击/气泡交互；不强行给一张静态图片套 WebM 动画。
- 形象与路径只在 PetPreferences 保存，不进入同步或导出，也不作为独立素材上传。屏幕操作仍遵循用户现有的截图授权，不能保证可见 Overlay 的像素永远不会出现在一次用户授权截图中。
- 恢复默认时回到原有内置皮肤选择，并清理不再使用的本地图片；图片丢失时回退可见内置形象而不是空白悬浮窗。

## 验证与交付

先完成上一项 0.10.9 媒体功能的本地检查与提交，桌宠实现单独提交、后续 APK 递增版本。保留现有模型、Search、Chat、Cache 及凭证，私人 Trace 继续只留本地。

JVM 覆盖 Session 取消/重复回调/快速完成 Run 关联、图片边界与 Preferences 重启恢复。Emulator 用真实触摸、录音 Activity 生命周期与可控 Speech Fixture 检查：一次说话只发一次请求，真实注册 phone_action 并打开安全测试 App，重复命令复用已有 Cache，取消不执行。图片覆盖导入/透明预览/应用/重启/恢复/坏图，及折叠尺寸下拖动和双击。

真实 ASR 与 Fixture 分开报告：可控文字输入能证明后半段 Loop 与设备操作，不能冒充真实麦克风识别成功。设备可用时验证真实识别服务启动/失败反馈与实机交互；需要实际人声时明确标注尚未验证，不等待用户替代全部 Emulator 测试。

同范围快速档遵守仓库测试规则；原有失败保留，不删除或削弱用例，不以本功能测试通过宣称完整共享树或 Release GREEN。用户认可本规格后开始实现。
