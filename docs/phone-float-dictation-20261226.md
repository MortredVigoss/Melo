# iPhone 聊天浮层与听写发送 · 2026-12-26

基线 `3c66c1e0`（iPhone 78）。沿用用户指定的浮层与双按钮交互。这里只修改手机聊天和共用听写支持，保留 Mac 的调用接口。真机、真实消息和系统授权不在本轮自动操作范围。

## 改动前的路径与判据

- **界面遮挡**。`ContentView.swift:ChatView` 在消息和输入区之间固定分配 94–138 点给 `ConversationPortrait`。改为在可滚动正文上叠加。`WorkspaceOpening.swift` 的 `PortraitLayers → PortraitView.layoutSubviews → ShoulderStars.update` 必须逐像素保留透明区域，不绘制实体轨道。检查发丝与球体外缘透字、拖动穿透、最后一行能上推、选择按钮可点击、上翻不被强制拉回。对照窄屏、键盘、降低动态效果和首页 hero。
- **F06、F13**。`ContentView.swift:ChatView` 在听写时禁用发送。`VoiceInput.swift:stop/complete` 只提交到草稿。新流程由本次显式发送请求绑定聊天、草稿、模型、附件和回复身份，确认尾句后才调用 `ChatStore.send/supplement`。反例包括结束回调重复、等待中切换对话或任务结束、取消、转写为空和超时。失败时不得发送草稿、意外新开请求或丢掉已有输入。
- **转写**。`SystemSpeechInput.swift` 通过 Apple Speech 识别，部分结果、终态和授权异步返回。只提示公开术语，不把聊天、账号或文件内容交给识别器作词表。验证麦克风结束、停录后尾字、已授权启动和过期回调。模拟引擎只验证程序时序，实际口音、设备和网络需真机单独实测。

## 界面与交互

- 聊天头像在输入区右上方独立叠放，不占正文高度。正常定位仍以最后一行消息为准，只有继续上推才用到头像后的留白。`ThreadEnd` 的回到底部判断扣除这段距离。头像不接收触摸，保留键盘展开、阅读执行详情及超短视口时的收起逻辑。
- 复用已有透明 WebP 立绘和发丝层。聊天不显示额外轮廓光，星球只裁切自身边缘，前后两层仍绕人物运动。首页保持原样。轻档继续沿用无星形象，降低动态效果或退到后台时不运行轨道动画。
- 录音时箭头直接停麦。收到非空的最终听写后，先把文字追加到草稿，再核对原对话、进行中的回复、模型、Agent、团队和附件。发起新消息或补充到同一轮。按麦克风只保留草稿。识别失败、空结果或超时时保留可用文字，不自动提交。取消和过期回调没有发送权。没有改变原有审批流程。
- 已获授权的 iPhone 直接准备音频输入，识别任务先于采集启动。沿用 Apple 的听写识别与现有语言选项，加入自动标点、公开术语和模型目录短语提示。只将确认文本交给原发送流程，不增加一次改写或意图分类模型请求。Apple 系统识别仍可能需要联网。参考 [Apple 短语提示](https://developer.apple.com/documentation/speech/sfspeechrecognitionrequest/contextualstrings) 与 [结束识别任务](https://developer.apple.com/documentation/speech/sfspeechrecognitiontask/finish())。

## 验收证据

- `npm run scope` 对 UI 测试选择了全部 758 个 JS 文件，按仓库的全量例外执行 `node scripts/check-quick.js`（9 项）及 `node scripts/run-focused-tests.js scripts/ios-interface-layout.test.js scripts/native-translations.test.js scripts/interface-terms.test.js desktop-ui/voiceInput.test.js`（19 项），均通过。五种语言目录已从 `ios/native-translations.js` 生成。
- `python3 ios/scripts/test.py --suite VoiceInputTests --suite RunProgressTests` 两组通过。覆盖迟到回调、同一外部 ID 重用、空终态、错误、超时、取消、同步结束与重复点击。给旧版和新版各注入 100 次中间回调（50 个不同片段），听写对象触发聊天页更新的通知从 100 次降为 0，预览区收到 50 次。该数据是事件计数，不代表语音耗时或准确率。记录在本地 `.tmp/phone26/`。
- `ios/scripts/test-connection-save-ui.py` 在全新 iPhone 17 模拟器（iOS 26.4）运行。`run-w66qoioq` 中头像穿透与末行上推、听写箭头发送完整尾字与麦克风留稿、输入框键盘、长回复及方案按钮通过。旧的执行详情测试在差异弹窗上点击了被遮住的详情按钮，补充先关闭弹窗、确认底层按钮可点的断言后，`run-kavdpio3` 中详情和大字号两项通过。共 6 个不同界面用例。模拟器专用听写信号仅在 Debug 预览中启用。未发送真实消息、未操作真实设备、未更新安装包。
- 实机仍需用同一环境、相同语句对比首个字出现时间、停麦至定稿时间、漏字和专名识别。未对识别率或真机延迟作数值承诺。
