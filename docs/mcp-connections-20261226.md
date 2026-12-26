# 外部工具服务（MCP）的连接规则

日期：2026-12-26。代码在 `src/mcp/`，从 `manager.js` 看起。

## 一个工具的定义写坏了

`toolDefinition.js` 逐个读定义。小毛病按最宽的意思理解：没写参数表就当没有参数，说明文字格式不对就当没写。读不懂的那一个不载入，同一服务的其他工具照常可用，名字和原因显示在「自定义 → 高级 → MCP 服务」。

模型服务只接受一部分写法（例如参数表最外层不能是“几选一”）。`src/tools/functionSchema.js` 把给模型看的那份放宽，调用时仍按原来的定义检查参数。还是不行的工具只把它自己去掉，不影响整个对话。

## 断线

`connection.js` 管一条连接，`callFailure.js` 判断一次失败说明了什么。

| 情况 | 怎么办 |
|---|---|
| 请求肯定没送到（连不上、被拒绝、会话已失效） | 重连后再发一次 |
| 请求送到了、没等到回答，工具声明自己只读 | 重连后再读一次 |
| 请求送到了、没等到回答，工具可能改动东西 | 不重做。回执是 `OPERATION_UNCERTAIN`，要求先核对，再告诉用户 |
| 重连一次仍不成功 | 显示未连接。下次用到或打开设置页时再试一次 |

状态有五种：正在连接、已连接、正在重新连接、未连接、已停止。远程服务断开时没有信号，所以打开设置页会问一声超过 30 秒没有往来的服务。

## 几个对话同时用浏览器

`presets.js` 里的浏览器改用 Melo 自带的 playwright-core（工具和原来的 `@playwright/mcp` 相同，不再临时下载）。一个浏览器程序服务所有对话，登录状态共用；每个对话只看得到自己打开的页面，和这些页面弹出的窗口（`browserPages.js`）。用户自己手动开的页面归最近用过浏览器的对话。一个对话结束只关它的页面，都不用了才关浏览器。

## 不要联网

“不要联网”时，自己会联网的外部工具一律不能用，不管程序是不是在本机运行。内置的四个里，浏览器、图表、Mermaid 联网，Markdown 转 PDF 不联网。用户自己加的服务默认按会联网处理，因为程序无从知道。

## 配置里新增的两项

写在 `config.json` 的 `mcpServers.<名字>` 里，都可以不写。

- `"network": false`：这个服务只在本机工作，“不要联网”时仍可用。写 `true` 表示会联网，还要求 Agent 有联网权限。
- `"sessions": "chat"`：每个对话单独一条连接，适合会记住上一步的服务。

## 网页登录

有些远程服务要用户自己的账号。Melo 按 MCP 规定的 OAuth 2.1 做：服务自己说明去哪里登录，Melo 打开那个网页，用户在浏览器里登录并同意，浏览器跳回本机，Melo 换到令牌。协议部分由 MCP 官方库完成，没有给任何一家写特例。

代码在 `src/mcp/login/`：`serverSignIn.js`（什么时候登录、续期、退出）、`callback.js`（本机回调）、`signInStore.js` 和 `keychain.js`（保存）。

怎么用：「自定义 → 高级 → MCP 服务」里添加服务地址，显示“需要登录”就点登录。

- 只有用户点了登录才会打开网页，也才会向服务登记 Melo。Melo 看不到密码。
- 令牌快到期时自动续期，几个调用同时发生也只续一次。续不了就显示“需要登录”，那次调用什么都没做，Agent 会请用户去登录。
- 服务要求更多权限时同样提示，再登录一次就带上新的权限。
- 退出登录会删掉本机的令牌，并请服务作废它（服务支持的话）。

### 令牌怎么保存

- 存在 MELO_HOME 的 `mcp-sign-ins.json`，只有当前用户可读，沙箱里的命令读不到。
- 在 Mac 上逐条加密（AES-256-GCM），密钥放在系统钥匙串，名字是 “Melo MCP sign-ins”。把文件夹拷走或备份出去，看不到令牌。换了 Mac 要重新登录。
- Linux 和 Windows 上没有接系统钥匙串，只靠文件权限保护。
- 令牌只放进发给那个服务的请求里。不进日志、设置页、对话和模型。
- 服务给出的登录地址必须是 HTTPS，也不能指向内网（服务本来就在内网的除外）。

### 哪些能接

2026-12-26 查公开资料，并让 Melo 对每一家走到生成登录网址为止。没有登录过任何账号。

| 服务 | 地址 | 用户要做什么 |
|---|---|---|
| Notion | `https://mcp.notion.com/mcp` | 点登录并同意。官方说明允许客户端自动登记 |
| Linear | `https://mcp.linear.app/mcp` | 点登录并同意。公开信息写明支持自动登记，没有实测 |
| Canva | `https://mcp.canva.com/mcp` | 先直接点登录，公开信息写明支持自动登记，没有实测。被拒绝就用下一行 |
| Canva（自己的应用） | `https://api.canva.com/connect/v1/mcp` | 在 [Canva 开发者网站](https://www.canva.com/developers/apps)建应用，打开 Canva MCP，填回调地址，把 Client ID 和 Secret 填进 Melo |
| Gmail、日历、云端硬盘 | `https://gmailmcp.googleapis.com/mcp/v1` 等 | 谷歌不接受自动登记。按[官方说明](https://developers.google.com/workspace/guides/configure-mcp-servers)用“个人模式”建一个应用，类型选桌面应用，勾选用于 AI Agent，把 Client ID、Secret 和要用的权限范围填进 Melo |
| GitHub、Slack | `https://api.githubcopilot.com/mcp/`、`https://mcp.slack.com/mcp` | 不接受自动登记，要自己注册应用。Slack 可能还要工作区管理员同意 |
| Figma | `https://mcp.figma.com/mcp` | 只让名单里的客户端接入，要先向 Figma 申请 |
| Adobe | 没有公开地址 | 目前不能接，见下 |

谷歌的服务不登录也能连上，所以先显示“已连接”。填好应用信息后才会出现登录按钮。权限范围要自己填，例如只读邮件是 `https://www.googleapis.com/auth/gmail.readonly`，不填会请求全部权限。

**Adobe**：官方页面只写了在 Claude 里使用，没有公布接入地址，也没有说明别的软件怎么申请。网上流传的一个地址对 Melo 的普通连接直接返回拒绝（403）。要接就得冒充别的软件，Melo 不这么做。等 Adobe 开放，或拿到它的书面许可后，用同一套流程就能接。

不支持：用网址当身份的登记方式（Client ID Metadata Document，需要 Melo 有自己的网站），和绑定密钥的令牌（DPoP）。只支持这两种方式的服务暂时接不上。
