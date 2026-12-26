# 选项按钮：提问和下一句

2026-12-26。三端共用的规则在 `shared/agent/askUser.js` 和 `shared/agent/choices.js`，数值和给模型看的说明在 `shared/protocol/agent-loop.json` 的 `choices`。

## 两种按钮

| | 提问（A） | 下一句（B） |
|---|---|---|
| 什么时候出现 | 有一件事只有用户能决定，而且会改变接下来怎么做 | 一次普通回答完整做完之后 |
| 谁决定 | 回答的模型调用 `ask_user`，给 2 到 4 个答案，可以推荐一个 | 回答的模型在末尾写一行 `[NEXT: … \| …]`，程序收走这一行 |
| 点了以后 | 按钮上的字作为用户的消息发出，接着做 | 按钮上的字作为用户的消息发出 |
| 能不能关 | 不能 | 设置里“回答后给出可点的下一句”，默认开 |

没有任何关键词或正则判断该不该问。程序只检查格式：答案至少两个、不重复、不超长。

## 提问怎样停、怎样接上

1. `ask_user` 必须单独调用。和别的工具一起调用时，这一批都不执行，请模型重来。
2. 先存好这一轮做过的步骤（`workRecord`，密钥遮掉），再保存问题，然后这一轮结束。内存里没有东西在等，所以可以明天再答，也可以先退出应用。
3. 用户点按钮或打字后，下一轮带上存好的步骤（`resumedWork`）。已经成功的写操作不会再执行一次，结果不明的仍按原规则先核实。
4. 答复送达后删掉记录。对话删除时一起删。

记录的位置：电脑 `<MELO_HOME>/desktop/pending-questions/<对话>.json`，iPhone `PendingQuestions/`，安卓 `AppData.askedWork`。只留在做事的那台设备上，不同步、不导出。换一台设备回答时，只能按对话里的文字接着做。

## 边界

- 选项不代表批准。写文件、执行命令、付款等仍弹原来的批准卡。
- 点按钮时，用户以前明确说过的限制继续有效，因为按钮上的字是模型写的。目前只有电脑端把限制存进记录，手机没有自己的限制判断。
- 按钮只在它是最后一条消息时能点。同步到别的设备也能看到。
- 连续两轮都以提问结束，而且第二次提问前什么都没做，第三轮就不再给提问工具。
- 团队成员不能提问，只有主 Agent 能问。
- 高风险、紧急、没查实、没做完或失败的回答不给下一句。
- 模型的输入上限低于 `minInputTokens` 时，两样都不给，免得挤掉对话历史。
- 语音里只念问题和答案，不显示下一句。
- Telegram、Discord 没有按钮，答案列成编号，回数字或直接打字都行。只有刚好是一个编号时才当作选择。
- 定时任务提问后停下，提醒一次。在任务的对话里回答后，任务恢复原来的时间。还在等批准的命令不会因为回答了问题就放行。

## 入口

- 电脑：`src/services/chat/execution/invokeModelNode.js`、`src/services/chat/pendingQuestion.js`，页面 `desktop-ui/features/chat/messageChoices.js`
- iPhone：`ios/Melo/AskUser.swift`、`AgentLoop.swift`，界面 `ContentView.swift:MessageChoicesView`
- 安卓：`chat/AskUser.kt`、`chat/SharedChatAgent.kt`，界面 `ui/MessageChoices.kt`
- Telegram、Discord：`src/services/remote/telegramPolling.js:answerByNumber`
- 定时任务：`src/reminders/taskRecord.js:answeredTask`

## 审计边界

看过并接上：三端主循环、流式草稿里隐藏标记行、历史消息、同步合并、对话删除、无人值守运行、宠物对话。没有改批准流程、成员循环和付费用量规则。真实模型问得多不多、建议准不准还没有测。
