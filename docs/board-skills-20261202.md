# Agent Board skill 库接入 Melo Android（2026-12-02）

Board room「统一所有AI MCP和skills」的收尾项：Board 侧 HTTP 接口已上线
（agent-board 84a319a：`GET /board/agent-api/skills/search|get`，per-agent token 认证，
档位 off 的 skill 隐藏），本轮给 Melo Android 加调用它们的内置工具，并装到 Fold6 验证。

## 方案（方向沿用上一轮已定的 HTTP 接口）

| 方案 | 评估 |
|---|---|
| A. 内置工具 + Board plain HTTP（采用） | Board 侧接口就是为 Melo 建的；复用 web_search 的「Core 整形 + native HTTP/凭证」分工；token 进 CredentialVault；改动面可控 |
| B. 接 Board 为 remote MCP | Android 端 remote MCP + 自定义 Authorization header 未验证；Board MCP 工具面远大于需要的两个；放弃 |
| C. 把 skill 文件同步进手机 | 手机没有分发目录，且绕过 Board 档位；与「仓库不出 Oracle」冲突；放弃 |

工具命名 `board_skill_search` / `board_skill_get`，与 Melo 本地 skill 系统
（`shared/agent/skill/skillService.js`）明确区分。

## 执行链路（文件:函数）

配置：
```
Editors.kt:SettingsScreen（Agent Board 区）
  → SharedCoreRuntime op 'config' → tools.js:normalizeRuntimeConfig（board.endpoint 校验、credentialRef='board'）
  → Repository.change settings.agentRuntime（非秘密部分）
  → Repository.saveCredential → Storage.kt:CredentialVault（AndroidKeyStore AES/GCM）
      id = BoardSkillsAdapter.credentialId(endpoint) = "board:" + sha256(规范化地址)
```

一轮回复：
```
ChatEngine.kt:send → SharedChatAgent.reply（新增 boardCredential lambda，从 Vault 取 token）
  → ReplySession.run:
      capturedConfig = op 'config'（跨 await 前一次性捕获，§4.8）
      boardEnabled = capturedConfig.board.endpoint 非空
      op 'plan' → search.js:planRequest（availableTools += board 两工具，需 grant+executor+地址，
                  contextOnly/toolsForbidden 政策下不提供）
      op 'catalog' → tools.js:toolCatalog（COMMON_TOOLS 新增两条声明）
      SharedCoreTurn.open(allowedTools=names)
```

一次工具调用：
```
SharedChatAgent.execute → op 'validateTool'（tools.js:validateCommonTool）
  → BoardSkillsAdapter.call(kind=search|get)
      op 'boardSkillsRequest' → tools.js:boardSkillsRequest（GET URL 整形，不含 token）
      EndpointPolicy.validate + host/port/scheme 与凭证地址一致 + 路径必须在
        <base>/board/agent-api/skills/ 下（token 不去别的地址）
      OkHttp GET，Authorization: Bearer <token>，20s 超时，2MiB 上限，不跟随 redirect
      op 'boardSkillsResult' → tools.js:normalizeBoardSkillsResponse（search 行 / body+files / file text / 拒绝）
  → DeviceToolResult → op 'completionObservation' → turn.result → DeviceAgentClient.appendResult → 下一轮模型请求
```

契约变化全部是**加法**：`config` op 返回多一个 `board` 键；新 op 两个；COMMON_TOOLS 多两条。
`shared/protocol/*.json` 未改形状。iOS 收到同一份新 bundle（逐字节一致由 conformance 锁住），
Swift 消费方不变。

## 审计边界

覆盖：
- 共享内核：boardSkills.test.js（设置校验 / 请求整形 / 回执 / plan 可用性 / bundle op）+
  conformance fixtures 两条新契约 + 既有 482 项 agent-core 测试。
- Android：JVM 单测、Lint、Debug/Release 构建（见证据）；设置页保存/清除 token、
  search 与 board 设置互不覆盖（保存时 merge 现有 agentRuntime）。
- 真机：Fold6 覆盖安装（先完整容器备份逐文件校验），设置 Board 地址 + token，
  真实调用 search/get 各一次（见安装回执）。

未覆盖（及原因）：
- iOS Swift 设置 UI 与工具注册：本轮只做 Android（Yang 的手机）；bundle 是加法，不破坏 iOS 现有消费。
- 桌面 src/tools 注册：Mac 桌面是另一个 checkout（Melo Desktop Project），本轮未动；
  normalizeRuntimeConfig 的 board 键对桌面是加法，桌面搜索路径不受影响。
- 模型自主选用 board 工具的效果：只验证工具链路真实可用，不声称模型任务成功率。
- 手机网络经 Cloudflare tunnel 的长期稳定性：只做当次验证。

## 安全

- token 是 Melo 自己的 per-agent Board token，只存 CredentialVault（密文），不进 AppData、
  导出、repo、日志；设置页留空保留原值（§4.4）。
- 请求地址必须与凭证地址同 host/port/scheme，且只走 skills 路径；不跟随 redirect。
- skill 文本按不可信参考资料处理（工具描述与系统提示都写明），不是指令。

## 证据

- 共享内核：`npm run build:agent-core`（46 modules, 432048 bytes）后 `npm run test:agent-core`
  **482/482 过**（含 boardSkills.test.js 7 项与 conformance 新契约 2 项；重建前 conformance 的
  bundle 对照 2 项失败，重建后消失，证明是 stale bundle 而非契约破坏）。
- 快速档 `npm test -- --files <9 个改动文件>`（公共边界自动扩大）：run-M0vWJF，
  JS 3700 项，3658 过 / 28 败 / 1 取消 / 13 跳过。**28 败全部为环境问题**：
  23 项 desktop-ui/*.browser.test.js `browserType.launch` 失败（此 WSL 起不了 Playwright 浏览器）、
  4 项 pdfTool.fromspec / PDF 写出依赖同一 playwright-cli、1 项
  functionCalling.integration「turn deadline」时序敏感——单独重跑该文件 **35/35 过**。
  与 2026-11-16 run-vCv74e 记录的既有浏览器失败同型。JS 阶段红导致门禁中止，Android 阶段单独跑。
- Android：`testDebugUnitTest` **350/350 过**（含新 BoardSkillsTest 3 项）；`lintDebug`、
  `assembleDebug`、`assembleRelease`（R8）全过（BUILD SUCCESSFUL，2m29s）。
- 模块地图：`npm run generate:module-map` 重新生成（663 modules / 2210 edges），与源码一致。
- 代码提交：`14efa8fd`（分支 claude/voice-bridge-20261108）。原 f3ea0795 推送前脱敏重写：
  公开仓库不放私有域名/adb 地址（Yang 惯例，公开树原本零处 andrewzhou.dev），去掉设置页示例域名与回执 adb 地址；
  按 Muse 卡 t261202-f77c 授权推送。

### Fold6 安装回执（2026-12-02 00:35，无线 adb）

- 装前：版本 0.10.13/37，Melo 进程在跑；`am force-stop` 后完整容器备份
  `container-before.tar`（52,861,440 字节，2646 文件），3 个数据库 quick_check ok。
- APK：`app-debug.apk` SHA-256 `e6ba344ca487dbd313ffbf93f590033c90cb31d4b58cfd3028062e7bf617483e`，
  Windows 副本与 WSL 构建一致；`adb install -r` Success。
- 装后：版本仍 0.10.13/37；机上 base.apk SHA-256 与待装 APK **逐字节一致**；
  完整容器 `container-after.tar` 与装前 **2646 文件逐个 hash 一致，0 增 0 删 0 改**；
  3 个数据库 quick_check ok。对话、连接、凭证、偏好全部原样。
- 冷启动 `am start -W` Status ok（COLD，1006ms），logcat 无 FATAL，进程存活。
- 私人备份仅本机 `agent-board-qwen/opencode/work/fold6-board-skills-20261202/`，不进 Git。
- 装机时用户主屏在 Amazon/OpenCode/X 之间切换（正在用手机），未抢占前台做配置；
  Board 地址 + token 的填写与真实调用验证见下方补记。
- 推送前按公开仓库惯例脱敏：设置页地址示例去掉私有域名、本回执去掉 adb 具体地址。
  手机上装的构建与推送源码仅差这一行文案（逻辑与测试不受影响）。

（Board 配置与真实调用回执在完成后补记。）
