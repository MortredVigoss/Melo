# Android 动作后等待：从固定 650 ms 改为条件化 settle（2026-11-28）

范围：Android 手机 harness 的"动作后等多久再读屏"这一段。参照 OpenPhoneUse（MIT）的 `service/IdleWaiter.kt`
与 `SettlePolicy` 重新实现，不复制其源码；归属声明写在 `DeviceSettlePolicy.kt` 文件头。

源码基准：worktree `~/workplace/Melo-opu`，分支 `feat/opu-harness-port`，起点 `5fe4ea80`
（`claude/voice-bridge-20261108`）。

> 流程偏离（如实记录）：本次先动手写代码、后补本文的执行链路与审计边界，违反 §3 的"修改前写出"。
> 用户指示是"直接把 implementation 做完"，但该指示不豁免 §3；下一块移植按规范先写链路再改码。

## 1. 为什么改

`MeloAccessibilityService` 在每个非 observe 动作后无条件 `delay(650)`。这个数字同时犯两个方向的错：

- 对已经画完的屏幕太长 —— 多数 tap 在 300 ms 内就稳定，剩下的时间纯等待；
- 对还在取内容的屏幕没有帮助 —— 650 ms 到了就读，读到半张页面，模型随后花 5–7 s 的往返
  在一个它已经离开的屏幕上做判断。

`docs/android-phone-harness-plan-20261114.md` 第 4.3 节的 S2 曾评估过事件驱动的等待，结论是"不做"，
理由是「点击后 0.5 至 0.8 秒才返回的内容会被漏读」。OpenPhoneUse 对这个具体顾虑有一条针对性的规则
（见 §4 的 `tooEarly`），所以本次重新采纳。

## 2. 执行链路（从源码读出，非模块地图推断）

```
模型 tool call（phone_tap / phone_type / …）
  → device/PhoneTools.kt            模型面 14 个 phone_* → 宿主的单一 android_device action
  → device/DeviceTools.kt:validate  字段白名单与参数校验
  → device/DeviceAgent.kt:execute   会话态、审批、trace
  → device/MeloAccessibilityService.kt:execute(arguments)
      ├─ 分发 action：tap / type_text / submit_input / swipe / scroll / collect / back / home / …
      ├─ 原生执行：performAction / dispatchGesture / performGlobalAction
      ├─ ★ 本次改动点：if (action != "observe") { invalidateObservation(); settleAfterAction(); checkSession() }
      ├─ settleAfterAction() → DeviceSettle.settle(rule, clock, lastEvent, waitForChange = true, pause = ::delay)
      ├─ observe()                  读窗口、建节点 JSON 与 outline、截图
      │    └─ DeviceWindowPolicy.awaitRest({generation}, {窗口 frame})   ← 未改
      └─ 返回 DeviceToolResult（形状未变）
```

读写的共享状态：

| 状态 | 写 | 读 | 本次变化 |
| --- | --- | --- | --- |
| `generation` | `onAccessibilityEvent`（仅当前 window 的 CONTENT_CHANGED / VIEW_SCROLLED / TEXT_CHANGED） | `requireFresh`、`invalidateObservation`、`awaitRest`、observe 的 `stable` 字段 | 不变 |
| `lastEventAt` | 同上，新增一行时间戳 | 仅 `settleAfterAction` | **新增** |
| `observedGeneration` | `observe` | `requireFresh` | 不变 |

异常与取消：`DeviceSettle.settle` 只等待，不抛业务异常；`pause` 实参是 `delay`，所以协程取消语义与原
`delay(650)` 完全一致（`DeviceAgent.cancel()` 仍能在等待中断开）。`checkSession()` 的位置不变，仍在等待
之后抛 `DeviceExecutionException`。

接口契约：未改 `shared/protocol/*.json`、未改工具 schema、未改 `DeviceToolResult` 形状，因此 iPhone 与桌面
两端不受影响，无需同源改动。

## 3. 审计边界

- **(a) 共享状态**：`generation` 的全部读写点已逐个核对（见上表），`lastEventAt` 是新字段且只有一个读者。
- **(b) 异常形态**：未改变，故不沿传播方向扩大。
- **(c) 接口契约**：无改动，故不进入另两端。

## 4. 机制与参数

五个结束条件取最早命中者（`DeviceSettleRule.decide` + `DeviceSettle.settle`）：

| 结束 | 条件 |
| --- | --- |
| `NO_CHANGE` | 动作后 `firstEventMs` 内没有任何计数事件 → 动作没有可见效果，早退 |
| `QUIET` | 距最近一次事件已过 `quietMs` |
| `STABLE` | 相隔 `stableGapMs` 的两次采样哈希相同 |
| `ANIMATED` | 页面持续在动但没有加载，且已过 `animatedCapMs` |
| `CAP` | 已过 `capMs` |

三条否决规则（任一成立则不采信本次采样）：采样 `busy`（可见加载指示）、采样 `truncated`（读树超时，
什么也证明不了）、以及 **`tooEarly`**：采样哈希与动作前的 `baseline` 相同且距开始不到 `firstEventMs` ——
这种"屏幕没变"更可能是变化还没显示，而不是动作无效。这一条正是 S2 当初顾虑的那个场景。

**参数选择（关键决定）**：`capMs = 650`，等于它替换掉的固定等待。

理由：一个永远不会安静的页面（地图、视频、还在流式加载行的列表）每次都会走到 cap。若 cap 大于 650，
这类页面会比改动前更慢。钉在 650 使最坏情况不变、更快的情况变快，因此本次是纯增量。把 cap 提高以换取
"慢页面读得更准"是独立的权衡，需要设备评测给出证据后再做；`DeviceSettleTest.theWorstCaseNeverExceedsTheFlatWaitItReplaces`
把这个决定钉住了。

实际效果（按机制推演，非实测）：无事件 600 ms（原 650）；有事件且 250 ms 内安静约 300–400 ms（原 650）；
一直有事件 650 ms（原 650，不变）。

## 5. 覆盖清单

读过并纳入审计：
- `device/MeloAccessibilityService.kt`：`onAccessibilityEvent`、`execute` 的动作分发与收尾、`settle`、
  `requireFresh`、`invalidateObservation`、`observe` 的节点 JSON 字段
- `device/DeviceWindowPolicy.kt`（全文）、`device/ObservationPolicy.kt`（全文）
- `device/DeviceTargetPolicy.kt`、`device/DeviceSafetyPolicy.kt`（为后续安全移植读，本次未改）
- OpenPhoneUse：`service/IdleWaiter.kt`、`screen/ScreenBusy.kt`、`screen/TreeCompressor.kt`、
  `agent/ScreenWatch.kt`、`agent/ScreenJournal.kt`、`agent/AgentLoop.kt` 的 speculation 与 trim 段

新增 / 改动文件：
- 新增 `device/DeviceSettlePolicy.kt`（纯逻辑，无 Android 依赖，可 JVM 测试）
- 新增 `app/src/test/java/com/melo/android/DeviceSettleTest.kt`（17 项）
- 改 `device/MeloAccessibilityService.kt`：`lastEventAt` 字段、`settleRule` 字段、`settleAfterAction()`、
  替换 `delay(650)`

## 6. 未覆盖清单与原因

- **采样端（STABLE / busy）未接通**：`settleAfterAction` 暂不传 `sample`，所以只有事件驱动的三种结束。
  原因：`busy` 判定需要节点 JSON 里的 `class_name` 和 ProgressBar 的 range 标记，当前 observe 输出没有这两个
  字段（已核对 `observe()` 的 `put(...)` 列表）。补字段会影响脚本缓存的节点指纹，属独立改动。
- **动画检测未实现**：`animatedSince` 形参保留，实参恒 `false`。因此 `ANIMATED` 分支在生产路径上不可达，
  动画页面走 `CAP`（650 ms，与改动前相同）。OpenPhoneUse 用 per-source streak 判定，需要按
  (windowId, className, eventType) 跟踪，属独立改动。
- **Emulator / 真机未执行**：本机无 AVD 与 emulator image，`androidTest` 全部未跑。真实模型未调用。
  按 §5 记为"本平台未执行"，不计为通过。
- **现有 `settle(1200, 350, 3000)` 未替换**：它在 `collect` 的翻页路径上，参数与语义不同，本次不动
  （§4.1 功能隔离）。
- **`verify-daily.js` 在 linux 上仍跳过 Android 阶段**：本次手工跑了 gradle JVM 并全绿，但脚本的平台判断
  未改（独立改动，见下）。

## 7. 验证命令与结果

```bash
cd android && ./gradlew :app:testDebugUnitTest          # 364 passed / 0 failed / 0 skipped（基线 347）
node scripts/scope.js <三个改动文件>                     # 受影响功能：无；另一端需核对：无
npm test -- --files <三个改动文件>                        # 快速档通过 0.2s；本平台未执行 Android JVM/Lint/Debug
node scripts/android.mjs check                           # 见 §8
```

JVM 基线对比：改动前 347 项全绿（同一 worktree，同一 SDK），改动后 364 项全绿，新增 17 项全部属本次。

## 8. 证据路径

- 快速档：`.tmp/test-runs/run-qcCTSE/summary.json`
- gradle JVM 报告：`android/app/build/reports/tests/testDebugUnitTest/index.html`
- Android Gate：`/tmp/melo-check.log`（本机临时，不入库）

## 9. 顺带发现（未处理，留给独立改动）

1. 这台 WSL 机器此前没有 Android SDK，本次为跑 JVM 测试装了 cmdline-tools + `platforms/android-37.0`
   + `build-tools;37.0.0`（不含 emulator image），`android/local.properties` 已写且是 gitignored。
   因此 `scripts/verify-daily.js` 对 linux 一律跳过 Android 阶段的判断现在偏保守，可以改成"按 SDK 是否
   可用"判断。
2. 2026 年的 SDK 包名带小版本（`platforms/android-37.0`），且 `sdkmanager` 已被 `android` CLI 取代
   （`android sdk install`，包名用斜杠）。装 SDK 的文档若有，需要更新。
3. `architecture/modules.json` 没有收录 `android/app/src/main/java/com/melo/android/device/`，所以
   `npm run scope` 对这次改动报"未归属功能"。手机 harness 的功能归属值得补登记。
