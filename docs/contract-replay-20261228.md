# 历史契约回放，2026 年 12 月 28 日

## 范围与实施前判断

在 75cd95f5 的隔离检出移植 b3f0dae7 中的 177 项历史检查。保留主线独立的 `verify:execution` 和当前的共享运行时。入口 `scripts/verify-contracts.js` 在一次性目录启动子进程，由 `scripts/contracts` 下的生成器与判据构建可重放的合成输入。检查覆盖共享权限、生命周期、预算、桌面审批与恢复、文件、发图和工具协议。每次回放只调用检出中的接口，运行时写入均限定在临时目录。模型、图片及连接器由本地夹具截获，无需账号、付费模型、用户资料、真机或远端测试。

| 类别 | 正常与否定条件 | 独立反例 |
|---|---|---|
| F01、F05、F07 权限和图片 | 合并授权只收窄对应范围，原输入顺序不变。中途要求改组或撤权就停止后续请求 | 无条件拒绝的限制函数也必须被判错。改变补充时点和图片身份，再看实际派发的字节 |
| F08、F09 文件 | 用户批准的同一版本才能保存或恢复，重复提交不能覆盖更新的文件 | 同长度的不同内容、同内容换身份、磁盘写满、篡改备份或目录清单均应失败 |
| F10、F12 协议 | 只派发来自完整合法终态的动作。逐项对比 28 个独立夹具 | 无效适配器不得因统一捕获异常而获得通过 |
| F13、F14 恢复与结算 | 未知外部操作不重发，重复回执不能再结算。正常提交、重启与有依据的重放可用 | 更换随机种子，核对不同调用乱序，比较同一编号的单项回放与全量记录 |

## 复现和计数

从项目根目录运行，需有项目依赖、sharp 和对应平台的原生目录操作模块。默认种子为 `20261220`，可以传入任意无符号 32 位整数。失败时退出码为非零。用 `--json` 获取逐项结果。

```sh
npm run verify:contracts
npm run verify:contracts -- --core --json
npm run verify:contracts -- --seed 20261220 --replay generated.37 --json
npm run verify:contracts -- --replay image.3.regroup --json
npm run verify:contracts -- --regressions --seed 7341 --json
npm run verify:contracts -- --regressions --seed 7341 --replay effect.file_edit.replace --json
```

| 检查 | 数量 | 计数口径 |
|---|---:|---|
| 共享核心 | 94 | 权限、终态、恢复各 1 项，预算预留和结算顺序 26 项，生成顺序 64 项，重复用量 1 项 |
| 桌面交接 | 32 | 重启 8、完成 5、外部操作 7、审批 4、图片 8 |
| 文件 | 23 | 保存和应用两条路径、恢复与磁盘故障 |
| 协议 | 28 | 同一份 `shared/protocol/tool-receipt-cases.json` 覆盖 Responses、Chat Completions 和 Anthropic |
| 默认合计 | 177 | `--core` 是其中 94 项。权限、终态和恢复各自下钻 262,144、4,096、2,744 种组合 |
| 第四阶段独立生成 | 61 | `--regressions` 单独执行，权限 16、图片 3、恢复 8、交付 11、效果分类 7、预算 16 |

主线 `verify:execution` 继续比较 ESM、共享包和 iOS 包的执行判定。默认 177 项直接使用当前检出的实现，另测实际桌面存储、文件和网络序列化边界。两组都覆盖的语义没有折合成新的任务数量。

## 保留判据，更新接线

- 权限穷举沿用两个九位布尔输入。原 `publicSocialOnly`、`appSearchForbidden`、`localSearch` 已退出 `shared/agent/turnAccess.js` 的继承集合，现有 `turnAccess.test.js` 明确要求忽略旧搜索标记。对应维度改为 `networkUnconfirmed`、`mediaUnconfirmed`、`deny_writeFiles`，在独立判据中固定列名。后续产品误删某项，生成器仍会检查。把全部权限一律关闭的反例仍有 227,152 个组合被判错。
- 原图片用例依赖消息里的词语触发付费请求，主线要求结构化解释。现在只提供模拟解释，补充交给生产 `parseInterpretation` 核实引文。继续保持设置、改变分组、撤权分别使用 `each/confirm`、`together/revise`、`noTools`。8 项仍检查实际提交的图片字节、顺序、保存数量、停止原因及重放没有新请求。
- Node 的 `src/providers/{streams,responseItems,anthropic}.js`、`src/openai.js` 和 `src/tools/toolProtocol.js` 在批准前核对终态与整批调用。截断的 JSON 使整批无效，结构完整但不符合某个工具参数约束的调用仍由对应工具逐项拒绝。明确的空输出可以保留服务已完成的搜索和正文，不能恢复服务已撤回的本地调用。未提供输出列表时只接受已封闭的条目。
- Android 的 `ToolStreamDecoder.kt`、`ModelClient.kt` 和 `DeviceAgentClient.kt` 共同核对流式和完整 JSON 回执。一个批次中显式重复的编号在分配前被拒。兼容服务省略编号与不同轮次复用编号仍按原机制关联结果。保留 `receivedTokens`、流错误分类、搜索引用和最终答案过滤。纯文字请求不接收任何混入的工具调用。

## 第四阶段的边界

`scripts/contracts/regression.js` 与 `contractObserver.js` 来自 b3f0dae7 对应的 `src/development` 文件。`regression.test.js` 移植了原 `contractGate.test.js` 的确定性、缺失观测、失败前缀测试，并加入全拒绝、全放行、漏判改组和命令行单项回放。旧 `turnAccess` 桥已撤除，16 个权限样本直接调用 `requestAllowsTool`，3 个图片样本经解释、限制提取和 `imageBatchChange` 校验。其余 42 个样本沿用共享核心接口。

常规预算失败由 `harness.js` 删除事件片段，只接受仍符合因果顺序且违反同一规则的更短反例。第四阶段另记录第一次偏离预期的步骤前缀。单项回放输出生成输入、预期和实际值，全部由种子与编号重建。这里的观察器与判据运行在同一个隔离子进程，不承诺抵抗恶意仓库代码，也不具备旧开发服务的证据签发权限。

旧 `contractGate.js` 的 Git 候选、自动写测试、工作容器、审批和发布路径未引入。本轮不改变 RSI、开发路由或发布权限。旧报告和实验数据保留在 b3f0dae7 的 `docs/contracts-{phases-1-2,phase3,phase4,live}-20261220.md` 与对应 `docs/evidence`，仅作历史追溯。

## 本地核验记录

隔离检出内的 `.tmp/contracts-reconcile/` 保存过程性记录，不纳入版本控制。结果来自本地合成夹具和回环 HTTP。没有调用真实模型、模拟器或真机，不能据此推算任务成功率、时延或费用改善。

| 实际执行 | 修复前 | 修复后 | 本地记录 |
|---|---|---|---|
| 原 177 项回放 | 122/177 | 177/177 | `full-before.json`、`full-final.json` |
| 核心子集 | 92/94 | 94/94 | `core-before.json`、`core-final.json` |
| 第四阶段单独回放 | 42/61，19 项找不到旧桥 | 种子 20261220 和 7341 各 61/61 | `regressions-1.json`、`regressions-final.json` |
| Node 协议及相邻单元和脚本 | 新分支原有的两份协议测试只过 11/34 | 扩展后 123/123 | `wire-red.log`、`node-final.log` |
| Node 聊天与工具的回环 HTTP | — | 48/48，协议图另 31/31 | `wire-http.log`、`wire-http-2.log` |
| Android JVM | 将原协议两类测试放到主线时 11/19 | 扩大到 7 类后 101/101，无跳过 | `android-red.log`、`android-2.log`、`android-2-results.txt` |

首轮 55 个未通过项包括旧权限和图片输入对当前主线不适配，不能视作 55 个独立产品缺陷。Node、Android 两组的修复前后专项范围不同，表中保留各自分母。Android 仅运行 `:app:testDebugUnitTest`，按 `ToolStreamDecoderTest`、`ToolCallIdsTest`、`ModelTransportLimitsTest`、`NetworkTest`、`DeviceAgentClientTest`、`ChatPhoneUseTest`、`PhoneToolsTest` 过滤。共享协议矩阵在 JVM 测试中占一个测试方法。
