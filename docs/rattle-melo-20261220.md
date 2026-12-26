# Rattle 对 Melo 的价值

2026-12-20 · 基于本机 `master 704d01f3` 的源码和 Anthropic 公开资料。只评估选型，未改产品代码。

**建议保留三端共用的 JavaScript 核心。** Rattle 最值得借鉴的是把关键规则写成能由机器核对的精确条件。第一项可以选本地账本的重复结算。即使 AI 重写整个结算函数，也要能说明每笔已结算的请求再次收到回执时，账本为何保持不变。

## 哪些收益成立

| 问题 | Melo 现状 | Rattle 能多做什么 |
| --- | --- | --- |
| AI 改完一段代码，遗漏了哪些输入？ | 用运行时检查、回放和测试约束行为，小范围可以穷举。 | 对用 Rattle 写的函数，用 AnTT 表达前提和结果要求，检查证明是否覆盖符合前提的所有输入。复杂条件仍要人或 AI 补证明。见[语言指南](https://github.com/anthropics/rattle/blob/main/rattle/docs/GUIDE.md#contracts)。 |
| 优化了实现，结果是否保持一致？ | 对比样例、共享包与源码的输出。 | 可以让不同实现满足同一份规格。官方 [zlib 示例](https://github.com/anthropics/rattle/blob/main/rattle/examples/zlib/README.md)就用一份参考定义约束三套实现，包括手写汇编。 |
| 能否直接覆盖 Mac 和手机？ | [桌面 Swift 外壳](../desktop-app/main.swift)启动 Node，直接导入[共享模块](../src/runtime/sharedAgentCore.js)。[打包脚本](../scripts/build-agent-core.mjs)生成同源 JS，iOS 用 [Swift 和 JavaScriptCore](../ios/Melo/SharedAgentCore.swift)，Android 用 [Kotlin 和 JavaScriptSandbox](../android/app/src/main/java/com/melo/android/core/SharedCoreRuntime.kt)。 | 官方仅支持 x86-64 Linux。其后端证明从中间表示延伸到目标机器模型，仍须信任前端。混入外部代码后，整份可执行文件超出该保证。见[官方限制](https://github.com/anthropics/rattle#open-questions)和[编译器文档](https://github.com/anthropics/rattle/blob/main/rattle/README.md#how-it-works)。 |

项目处于研究预览，官方声明目前不维护、有已知缺口，不建议用于生产或验证不可信代码。官方所说的十倍是相对 Rust 的调试构建速度目标。Melo 的模型响应、网络、语音和工具等待时间需要另行实测。[项目说明](https://github.com/anthropics/rattle#rattle)和[安全说明](https://github.com/anthropics/rattle#security-considerations)。

## 两处具体判断

1. **权限合并**。[narrowTurnPolicy](../shared/agent/turnAccess.js) 合并本轮限制。[桌面策略](../src/services/chat/execution/turnToolPolicy.js)处理用户补充，[工具执行器](../src/tools/executor.js)在实际调用前重新检查。历史穷举只覆盖合并函数。若只要求保留旧限制，把全部限制都设为真也能通过。还要明确允许增加的限制，才有机会发现正常功能被误禁。
2. **本地用量账本**。[usageBudget](../shared/agent/usageBudget.js) 处理预留和结算，由 [Node](../src/runtime/usageLedger.js)、[Swift](../ios/Melo/UsageBudget.swift) 和 [Kotlin](../android/app/src/main/java/com/melo/android/network/UsageBudget.kt) 接入。候选规则是对有效账本和唯一请求 ID，首次有效结算只改变目标待结算记录，重复结算保持整本账不变。任意长度的账本和回执序列比有限的权限位更适合研究形式化证明。该规则无法保证服务商只扣一次费，也不涵盖文件写入失败、并发调度或重启恢复。用 Rattle 单独证明一个参考实现，也不能直接证明在用的 JS 代码。

## 本机核验与复现

当时在仓库根目录使用 Node v22.22.2，Darwin arm64。共享包校验通过，共 52 个模块。权限、预算、账本和回放共 32 项测试通过，0 失败、0 跳过。包含 Node VM 内的打包产物回放。未构建 Rattle，未测真机、真实模型、外部计费或性能。

```sh
npm run check:agent-core
node --test --test-reporter=spec shared/agent/turnAccess.test.js shared/agent/usageBudget.test.js shared/agent/taskReplay.test.js shared/agent/budgetBridge.test.js
```

对两份各有 9 个布尔值的完整策略，逐项取并集。禁用工具或只用上下文会禁止获取网页，禁止获取网页会禁止搜索。按这一口径，262,144 对输入无遗漏或多加限制。把 9 项一律设为真的错误对照也无遗漏，却有 227,152 对多加了限制。此项仅验证布尔值组合，未覆盖自然语言识别、不完整快照、异步撤权或实际工具执行。

旧脚本会把所有权限状态两两比较，成本为 4 的权限项数次方。到 `605c0a62`，`TURN_LIMITS` 已有 23 项，不能继续用 9 项时的穷举脚本。当前可在仓库根目录执行以下两组回归，核对限制合并和规则族。覆盖范围与历史穷举不同。

```sh
node --test shared/agent/turnAccess.test.js shared/agent/interpretation/restrictionsFamily.test.js
```
