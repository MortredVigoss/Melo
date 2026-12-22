# Telegram 与 Discord 私聊白名单 · 2026-12-22

## 问题

- Telegram：`shouldReplyToTelegramMessage` 对 `chatType === 'private'` 直接回复。任何人找到机器人用户名就能私聊，用主人的模型额度得到回复，消息和附件也会存进 Melo 的会话。
- Discord：私聊同样直接回复。另外，轮询用的 `GET /channels/{id}/messages` 返回里没有 `guild_id`（只有网关事件带），所以服务器频道里的消息也被判成私聊，频道里任何人都会得到回复。
- 两个渠道目前都在 `src/shared/channelAvailability.js` 里归档，不轮询。缺口在恢复渠道后才会生效。

## 改了什么

- 每个渠道新增 `allowedSenderIds`：数字用户 ID 列表，存成 `"id, id"` 字符串。只存 ID，不存名字或消息。
- 规则（`src/domain/agent/agentChannels.js:isPrivateSenderAllowed`）：私聊只回复列表里的人；列表为空就不回复任何私聊。群聊不受影响，仍按原来的打分规则。
- Telegram：在解析消息之前就检查原始 update，不在名单里的私聊不下载附件、不转写、不存会话、不写进渠道状态预览、不发给模型，只推进 offset。调试日志只记 update_id，不记发送者。
- Discord：解析后（解析不下载任何东西）立即检查，同样不存、不预览、不回复。`latestProcessableDiscordMessage` 在消息没有 `guild_id` 时用配置的服务器 ID 判断是否群聊。
- 回复判断 `shouldReply…` 里的私聊分支也改为查白名单，双重保险。
- 保存配置时，表单里没有白名单字段就保留已存的名单（`mergeChannelsWithStaleDraftGuard`）；“测试连接”传空值时不清空名单。
- 设置界面：Discord 卡片加了“允许私聊的用户 ID”输入框。Telegram 卡片目前已从界面移除，恢复 Telegram 时需要把 `telegramAllowedSenderIds` 输入框加回来（保存逻辑已支持）。

## 对现有配置的影响

- 恢复渠道后，私聊默认不再回复，需要先在设置里填自己的用户 ID。
- Discord 若没填服务器 ID 而轮询的是服务器频道，消息仍会被当作私聊，只回复名单里的人。

## 隐私

按《1988 年隐私法》澳大利亚隐私原则（APP 3、APP 11）的“只收集需要的信息”思路：陌生人的私聊消息、名字和附件都不保存；白名单只存主人自己填的数字 ID。这只是工程上的对照，不是法律意见。

## 验证

- `src/domain/agent/agentChannels.test.js`：名单规范化与判断。
- `src/desktopStore.discord.test.js`：没有 `guild_id` 时用配置的服务器 ID。
- `src/services/remote/privateSenderAllowlist.source.test.js`：两个轮询器在解析、存储、预览、回复之前检查名单（轮询器没有注入点，沿用 `pollingOffset.source.test.js` 的结构检查方式）。
- `src/services/agent/agentProfileService.test.js`：保存时保留名单。
- 未验证：真实 Telegram 和 Discord 机器人（两个渠道已归档）；设置界面的浏览器测试（本环境无法启动 Chrome）。

## 合并后补充：界面翻译

- #23 在 Discord 卡片加的三句中文没有进 `desktop-ui/translations.js`，其他四种语言的界面会直接显示中文。#23 的选组没有包含 `desktop-ui/i18nCoverage.test.js`，合并后 master 跑全量才失败。
- 补上三句的英、日、韩、西译文，并重新生成 `ios/Melo/Localizable.xcstrings` 和 `ios/Melo/Scene/`（`scene.js` 只多出这三行译文）。
- 译文未经母语者校对。
