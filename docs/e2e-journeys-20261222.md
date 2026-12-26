# 端到端测试整理 · 2026-12-22

## 为什么

用户认为单元测试用处有限，更看重端到端测试，也不想每次跑几千条。盘点后发现，慢的主要是串行运行的浏览器测试，单元测试很快，整批删除省不了多少时间。所以做法是补齐核心流程、让失败看得懂、缩短等待，单元测试只删已被新流程盖住的几条。

基线 `bd0efdf9`。先做共用底座，再按功能各开一个 PR，全部已合入 master。

## 现在有哪些流程

| 流程 | 测试 | 覆盖 | PR |
| --- | --- | --- | --- |
| 共用底座 | `src/testSupport/e2e/`，自测 `journey.http.test.js` | 真实服务、本机假模型、浏览器页面、失败证据、超时收尾 | #34 |
| 首次连接到聊天 | `desktop-ui/e2e/firstChat.browser.test.js` | 空资料、连接模型、发送、中途停止、重启后找回对话再发 | #36 |
| 授权和改文件 | `desktop-ui/e2e/approval.browser.test.js` | 只允许这次、拒绝、同一轮两处改动、始终允许、在设置里撤销，每步核对磁盘上的文件 | #39 |
| 电脑和手机同步 | `mobile-sync/sync.browser.test.js` | 手机消息到桌面、两边改同一项目、选定一方、删除后离线设备不会带回来 | #37 |
| iPhone 连接到聊天 | `ios-ui.yml` 运行 `testSaveKeyThenReopenAndUseConnection` | 存连接、重开、测试连接、设为默认、发送、看到草稿、收到回复、停止 | #38 |
| 模型判断意图 | `src/services/chat/interpretation/modelJudgement.http.test.js` | 在设置里开启，三种没有关键词的说法挡住联网，读取超时或不合格时先问，拒绝和允许各一次，再恢复默认 | 2026-12-24 |
| 模型判断意图（默认） | `src/services/chat/interpretation/modelDefault.http.test.js` | ChatGPT 连接、不改设置：换说法也能挡住联网或安排检索，回复中途补充限制，选回旧规则 | 2026-12-25 |
| Android 核心流程 | 标了 `@CoreFlow` 的 13 条 | 连接、聊天、同步、搜索、操作手机、审批、提醒 | #35 |

上表每个 PR 都故意改坏过产品，确认测试会变红并写出名字，随后恢复。改坏的代码都已恢复，#36 的试验提交和撤销提交留在历史里。

`topics`、`liveRun`、`usageBudget`、`taskPermissions`、`capabilityElevation`、`agentSettingsSecurity` 六个旧浏览器测试也改用底座。原来的断言保留。`topics`、`liveRun`、`usageBudget`、`capabilityElevation` 不再在通过时存截图。

## 怎么写一条新流程

- 用法见 `src/testSupport/e2e/journey.js` 开头。测试文件自己调用 `test`，并在源码里写出 `src/server.js`，选组靠它识别。
- 打开页面的流程要写明 `locale`，不依赖机器语言。
- 模型只回答对话。底座自带完成核对和记忆抽取的默认回答，出现其他内部请求时测试会失败，除非用 `internal.other` 回答。
- 底座去掉 `MELO_`、`OPENAI_`、`ANTHROPIC_`、`CODEX_` 开头的环境变量和本机 Codex 登录，对话不会连到真实账号。`MINIMAX_API_KEY` 还没去掉，涉及语音或图片的流程要自己清掉。
- 浏览器测试经页面用到的文件，选组从静态导入看不出来，要在 `architecture/module-annotations.json` 登记，再运行 `npm run generate:module-map`。
- 失败时看 `.tmp/e2e/<文件和测试名>/`：错误、服务日志、模型请求、页面截图和文字。

## 时间

| 检查 | 之前 | 之后 |
| --- | --- | --- |
| Linux 全量 JS | 一台机器，13 次成功运行的中位数 365 秒 | 三台机器，最慢的一台 135 至 187 秒 |
| Android | 约 23 分钟 | 8 至 15 分钟，全部模拟器测试改为每晚一次 |
| iPhone | CI 只编译，不打开 app | 新增一条流程，7 至 13 分钟 |

以上耗时不含排队。12 月 22 日有检查因未分配到 GitHub 的 Mac 而取消。按[开发规范第 5 节](../MELO_DEVELOPMENT_STANDARD.md#5-按影响范围验证)，使用本地验证结果，不手动重排。

## 顺带修好的问题

- 正常关闭 Melo 时如果正在算向量，服务会崩溃。现在算完当前一条再退出，5 秒算不完就强制结束（#40）。出错后的紧急退出和命令行补算记忆时按 Ctrl-C 不在这次修复里，另行处理。
- 手机搜索超时有时误报成“请求中断”（#35）。
- 几处旧测试会误报失败。`team.test.js` 只等固定次数，改为等到成员真正开始。`loopTrace.integration.test.js` 受产品 100 毫秒的写盘时限影响，改为在测试里放宽时限（都在 #34）。Android 的通知测试只看一次，等待函数会重复检查，改为等到条件成立（#35）。

## 删掉的测试

只删重复的检查，对应的替代写在各 PR 里：#36 删 4 条读源码文本的断言，#39 删 1 条测试和 2 处读源码文本的检查，#37 把两份 HTTP 测试并成一份。安全、数据迁移和冲突合并的单元测试全部保留。

## 还没覆盖

- 真实模型、真实账号、实体手机和 Mac 正式窗口。
- 授权流程里的删除、移动、命令和敏感路径。
- Swift 的同步代码。电脑和手机同步这条流程用仓库里的 JavaScript 协议模拟手机，Kotlin 与 Node 服务的双向同步由 Android 核心流程覆盖。
- `projectR1.browser.test.js` 在 CI 里等页面超时过一次，原因未查清。
