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

> **2026-11-28 第二步纠正**：下面第一条的理由是错的，已在第二步推翻，保留原文以便追溯。
> `class_name` **本来就在**节点 JSON 里（`MeloAccessibilityService.kt:913`
> `put("class_name", node.className?...)`）。第一步得出"没有这个字段"的结论，是因为用
> `cut -c1-120` 截断了 grep 输出后基于截断内容下判断。更重要的是，busy 判定根本不需要经过 JSON：
> `DeviceSettle` 的 `sample` 在 service 内部执行，可以直接读 `AccessibilityNodeInfo` 树，因此既不动
> observe 的输出，也不动脚本缓存的节点指纹。原文把"模型看到的 JSON"和"service 内部能访问的节点树"
> 混为一谈。第二步按正确理解实现，见 §10。

- ~~**采样端（STABLE / busy）未接通**：`settleAfterAction` 暂不传 `sample`，所以只有事件驱动的三种结束。
  原因：`busy` 判定需要节点 JSON 里的 `class_name` 和 ProgressBar 的 range 标记，当前 observe 输出没有这两个
  字段（已核对 `observe()` 的 `put(...)` 列表）。补字段会影响脚本缓存的节点指纹，属独立改动。~~
  （理由不成立，见上方纠正。）
- ~~**动画检测未实现**：…OpenPhoneUse 用 per-source streak 判定，需要按 (windowId, className, eventType)
  跟踪，属独立改动。~~ 理由很弱：`onAccessibilityEvent` 已经拿到这三个值，streak 判定是约 12 行纯逻辑。
  真实原因是第一步把"小改动"的边界划在了"不碰 service 内部"，而正确的边界是"不碰对外契约"。第二步补上。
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

---

# 第二步：接上采样端与动画检测（2026-11-28）

用户质疑第一步不做 busy / 动画检测是不是偷懒。复查后确认：**第一步给的两个理由一个错、一个弱**（见 §6 顶部
的纠正）。本步补上。本节按 §3 在动码前写出。

## 10. 执行链路（第二步新增的节点标 ★）

```
onAccessibilityEvent(event)
  ├─ generation++ ; lastEventAt = now                      （第一步）
  └─ ★ animation.onEvent(event.windowId, event.className, event.eventType, now)
          → 同一 (windowId, className, eventType) 持续 STREAK_GAP_MS 内不断触发超过
            ANIMATION_STREAK_MS ⇒ 判为动画，记 lastAnimatedAt

observe()
  ├─ visit(root, …) 遍历节点树，建 JSON / outline            （已有）
  └─ ★ 同一次遍历里累加稳定哈希 → observedScreenHash
          每个节点的贡献来自纯函数 DeviceScreenHash.mix(seed, className, label, flags)

动作执行完
  → settleAfterAction()
      → DeviceSettle.settle(
            rule, clock, lastEvent, waitForChange = true,
            ★ animatedSince = animation::animatingSince
            ★ sample        = { deadline -> scanScreen(deadline) }
            baseline        = 不传，理由见 §10.1
        )
          └─ ★ scanScreen(deadline)
                → selectedWindow(null).root
                → 遍历（深度/节点数上限同 observe；任何失败或超 deadline ⇒ truncated）
                    每节点调纯函数：
                      DeviceScreenBusy.looksLoading(className, text, description, rangeInfo != null)
                      DeviceScreenHash.mix(seed, className, label, flags, actionable)
                → DeviceScreenSample(hash, busy, truncated)
```

共享状态变化：

| 状态 | 写 | 读 | 本步变化 |
| --- | --- | --- | --- |
| `animation` 的 streak map | `onAccessibilityEvent` | `settle` 的 `animatedSince` | **新增**（实例字段，容量上限 64，过期清理；`begin()` / `end()` 调 `reset()`） |
| `lastEventAt` | `onAccessibilityEvent`，**但动画事件不再更新它** | `settle` | 语义收紧 |
| `generation` | `onAccessibilityEvent`，动画事件照旧计数 | `requireFresh` 等 | **不变**（改它会动 `stale_screen` 判定，超出本步范围） |

## 10.1 为什么最终不传 `baseline`

链路设计阶段打算用 `observe()` 的哈希当 baseline。实现时发现不可行，记录结论：

`observe()` 的遍历带着 `MAX_EXPORTED` 截断、`ScreenMask` 掩码和 secret 字段清空，它算出的哈希与
`scanScreen()` 的不可比；要让两者可比就得在两处手工维护同一套规则，必然 drift。动作前单独再遍历一次是
约 140 ms（11-14 实测"只读一屏约 0.14 秒原生"），占 650 ms 预算的五分之一，代价高于收益。

顶住这个缺口的是两条已有性质：`DeviceSettle` **只在 UI 事件到达之后才采样**，所以"屏幕完全没变"走
NO_CHANGE 分支、根本不进采样；而内容正在到达时连续两次采样会不同，这正是阻止 STABLE 的条件。剩下的边界
（有事件、目标内容未到、且两次采样恰好相同）需要真机数据才能判断是否真实存在。`DeviceSettle` 的
`baseline` 形参保留，加回来只是一行。

## 11. 审计边界（第二步）

- **(a) 共享状态**：三个新状态各只有一个写者和一个读者，已在上表列出。`observe()` 的遍历被改动（增加一个
  累加器），因此 `visit()` 的所有提前 return 分支（`MAX_VISITED` / `MAX_EXPORTED` / `MAX_DEPTH` /
  `!isVisibleToUser` / 密码字段 / 不相交 bounds）都要核对哈希是否仍然确定——同样输入必须同样输出。
- **(b) 异常形态**：`scanScreen` 的所有失败（窗口不可读、节点被回收、超 deadline）必须转成
  `truncated = true` 而不是抛异常，因为 settle 只是等待，不该把动作判成失败。这是本步的关键不变量。
- **(c) 接口契约**：仍不改 observe 的 JSON 输出、工具 schema、`DeviceToolResult` 形状，故不进入另两端。

## 12. 停止条件（第二步）

- 到 `observe()` 的节点遍历为止：JSON 与 outline 的构造逻辑未改，由既有测试覆盖。
- 不进入 `ScreenOutline` / `ScreenMask` / `DeviceTargetPolicy`：哈希只读 className 与 label，不改掩码与
  敏感判定。
- 不进入脚本缓存（`ScriptRecorder` / `VerifiedScriptPublisher`）：observe 的输出未变，节点指纹不变。
  这一条是第一步搞错的地方，本步明确核对：哈希只存在 service 的内存字段里，不进任何序列化输出。
- 不碰 `collect` 路径的 `settle(1200,350,3000)`。

## 13. 结果与风险

JVM 387/387 通过（第一步后是 364，本步新增 23：`DeviceScreenRestTest`）；`node scripts/android.mjs check`
全绿（lintDebug、lintVitalRelease、assembleDebug、assembleRelease 含 R8、testDebugUnitTest）。

`capMs` 仍保持 650，本步没有动。**提高 cap 不在范围内**：那需要真机证据证明"多等换来更准的读屏"值得，
而这台机器没有 AVD。本步的产出是让 `STABLE`、busy 否决、`ANIMATED` 三条在生产路径上可达。

五条结束分支现在的可达性：

| 分支 | 何时 |
| --- | --- |
| `NO_CHANGE` | 600 ms 内没有任何计数事件 |
| `QUIET` | 距最近一次计数事件 250 ms。动画页面也走这条——动画事件不更新 `lastEventAt` |
| `STABLE` | 相隔 120 ms 的两次采样哈希相同 |
| `ANIMATED` | 450 ms 之后，且既有真实活动（所以 QUIET 等不到）又有动画源 |
| `CAP` | 650 ms。busy 页面、`truncated` 采样、以及一切兜不住的情况 |

### 未覆盖与真实风险（无法本机验证）

- **`ANIMATION_STREAK_MS = 800` / `STREAK_GAP_MS = 250`** 是 OpenPhoneUse 在物理机调出的阈值。若某个真实
  App 在加载时也产生持续 800 ms、间隔小于 250 ms 的同源事件流，会被**误判为动画**，于是在 450 ms 早退并
  读到未加载完的屏幕。误判被四重条件削弱（已过 `animatedCapMs` 且采样不 busy 且不 truncated 且不 tooEarly），
  但 tooEarly 这一层本步没启用（§10.1），所以保护比 OpenPhoneUse 少一层。
- **busy 的中文词表由本次自行补充**（`加载`/`載入`/`载入`/`请稍候`/`正在加载`/`正在载入` + 原有韩英）。
  真实中文 App 可能只有一个转圈图标而没有文字，此时靠 `ProgressBar` / `ProgressIndicator` 的 className 加
  `rangeInfo == null` 判定；该判定在 Compose 的各种进度指示器上是否都成立，未验证。
- **省了多少毫秒没有实测**。"普通页面从 650 降到 300–400"是按机制推演，不是测量。
- **Emulator 与 Fold6 均未执行**，真实模型未调用。`scanScreen` 的遍历在真实深树上的耗时未测，它发生在
  settle 的预算内（超 deadline 置 truncated），但与 observe 自身的 140 ms 叠加后的总开销未量。
- **`generation` 的语义未动**，所以动画页面仍会频繁触发 `stale_screen`（既有问题，见
  `docs/android-dynamic-ad-freshness-20261026.md`），本步不改善也不恶化。

这些风险的共同点是只能靠设备评测回答。因此在继续移植 ScreenJournal / Speculation / Reasoning 回传之前，
建议先把任务级评测跑起来（见 `docs/android-browser-cache-evaluation-20261027.md` 已有的方法与
`MobileTaskBenchmarkTest.kt` 已有的独立验收，缺的是任务集外置与结果聚合）。

---

## 14. 交接：当前状态与下一步（2026-11-28）

### 已完成（两个本地提交，未推送）

```
0e35ee55  feat(android): judge loading and animating screens while settling
882cb570  perf(android): settle after an action instead of waiting a flat 650 ms
```

worktree `~/workplace/Melo-opu`，分支 `feat/opu-harness-port`，起点 `5fe4ea80`。
JVM 387/387，`node scripts/android.mjs check` 全绿。

### 环境（本次在这台 WSL 上重建）

此前整个 Android SDK 被清空（`~/.android/` 里只剩 `modem-nv-ram-5580` 这类模拟器残留文件）。本次装了：

```
~/Android/Sdk/cmdline-tools/latest     # sdkmanager 已弃用，现在是 `android sdk` 子命令，包名用斜杠
~/Android/Sdk/platforms/android-37.0   # 2026 年的包名带小版本，`platforms;android-37` 不存在
~/Android/Sdk/build-tools/37.0.0
~/Android/Sdk/emulator                 # 853 MB
~/Android/Sdk/system-images/android-36/google_apis/x86_64   # 4.3 GB
android/local.properties               # sdk.dir，gitignored
```

`/dev/kvm` 可用（AMD-V，嵌套虚拟化已开），WSL 配额 24 GB 内存。**没有 `/dev/dri`**，所以 `-gpu host`
不可用，只能软件渲染。

### 评测用的模拟器（已就绪）

```
AVD       Melo_Benchmark_36    1080x2340, density 420, hw.ramSize 3072
启动       12 秒 boot
截图       1.2 MB 真实内容，不是全黑 —— 软件渲染在这里够用
APK       app-debug.apk 已装 (Success)
无障碍     enabled_accessibility_services 已设，dumpsys 里 bound = 2
动画       window / transition / animator scale 全部 0，两次运行才可比
快照       `bench`  68 MB  2026-11-28 02:26:33
```

启动与恢复（脚本都在 `/tmp`，内容见下方"坑"的第 2、3 条）：

```bash
# 启动（必须放在一个常驻的 shell 里，见坑 2）
wsl -- bash -lc "export ANDROID_AVD_HOME=/home/zhouy/.android/avd; \
  exec /home/zhouy/Android/Sdk/emulator/emulator -avd Melo_Benchmark_36 \
  -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -no-snapshot"

# 等它起来
wsl -- bash /tmp/emu-wait.sh

# 每个任务前恢复基线
adb emu avd snapshot load bench
```

`scripts/android-target.js` 的 `fixtureEmulator()` 要求"恰好一个 ready 的 emulator、serial 以
`emulator-` 开头、ADB server 上没有其他设备"——这条守卫保证测试永远跑不到 Fold6。

### 下一步，按优先级

1. **把 settle 的结束原因接进 trace（约半小时，不碰模拟器）**
   `settleAfterAction()` 现在丢掉了 `DeviceSettle.settle` 的返回值。应经由 `LoopTrace.emit` 记下
   `NO_CHANGE / QUIET / STABLE / ANIMATED / CAP` 与耗时，这是本次两步改动唯一的直接仪表：
   若 `CAP` 占九成说明 settle 几乎没生效，若 `ANIMATED` 频繁出现说明 800 ms 阈值误判。
   注意 `docs/android-unified-loop-20261028.md` 的 trace 纪律：缺数据写 null，不写 0。

2. **任务集参数化**（方案见下）

3. **A/B 跑一次**：加一个 DUMP 权限保护的 debug 广播切换 `settleRule`，`--settle off` 回到固定 650 ms，
   同一快照、交错顺序跑两遍再比较。这才是回答"这两步有没有用"的唯一办法。

4. 之后才是 ScreenJournal + 旧屏幕 elide、Speculation、Reasoning 回传。


### 评测 MVP（第 3 步的方案）

新建 4 个文件，复用 5 样已有的，从 OpenPhoneUse 的 `bench/run.py` 逐行照抄约 80 行纯环境逻辑
（`lock_device` 设备互斥锁、`check_screen_capture` 空截图自检、`load_snapshot`、`sync_clock`、
`reset_chrome`，以及 `score.py:79 task_score` 的加权公式）。`run.py` 本身不能改造：它依赖 OpenPhoneUse 的
`chat.db` schema 和 5 个 `DEBUG_*` 广播，而 Melo 的 host 侧全是 Node。

```
新建  bench/device/tasks.json          把 MobileTaskBenchmarkTest 的 when(case) 七个 goal 搬成声明式
新建  TaskSuiteRunnerTest.kt           把 MobileTaskBenchmarkTest 参数化，不是重写
新建  scripts/bench-device.js          host runner：选机 + 锁 + 快照 + 时钟 + 加权分 + report.md
新建  bench/device/README.md           照 bench/memory/README.md 写明"不测什么"
复用  scripts/android.mjs 的环境编排、scripts/eval-loop-traces.js 的 inspectTrace()
      MobileTaskBenchmarkTest 的 observe 独立验收与 runTag 防 stale、debug *FixtureActivity + 8892/8893
      DeviceTaskLoop 的 status / verification 字段
```

A/B 需要一个 DUMP 权限保护的 debug 广播切换 `settleRule`（参照 OpenPhoneUse 的
`PhoneUseAccessibilityService.kt:363` 与 `DebugProbes.kt:40`），`--settle off` 回到固定 650 ms，
同一快照、交错顺序跑两遍再比较。

### 本次踩到的坑，留给后面

- **`cut -c1-120` 截断 grep 输出后下结论**，导致第一步误判"节点 JSON 没有 class_name"（见 §6 纠正）。
  读源码确认字段时不要截断行宽。

- **1856×2160 的软件渲染会把整个 WSL VM 搞崩**：`Wsl/Service/0x80072746`，连接断开、VM 重启。
  `docs/android-browser-cache-evaluation-20261027.md` 里那个 1856×2160 应该是当时有 GPU 直通的配置。
  换 1080×2340 后 12 秒 boot、负载 1.13，稳定。OpenPhoneUse 警告过 swiftshader + `-no-window` 会让截图
  全黑（它因此作废过一次 45 分钟的完整运行），但在这台机器上截图是真实的（1.2 MB，像素不单一），
  所以那个警告在这里不成立——不过每次跑之前仍然应该做空截图自检，这是便宜的保险。

- **WSL 在最后一个 shell 退出后会关闭整个 VM**，所以 `nohup` 启动的 emulator 会跟着被杀。
  现象是"刚才还 `emulator-5554 device`，下一条命令就 `no devices/emulators found`"。
  模拟器必须跑在一个常驻的 shell 里（OpenCode 的 background shell 即可），那个 shell 关掉模拟器就没了。
  快照已存，所以丢了就重启再 `snapshot load bench`。

- **从 Windows 的 pwsh 调 `wsl -- bash -lc '...'` 时，命令里的 `$VAR` 会被 pwsh 吞掉或展开**。
  本次实际踩中两次：第二次是 `$HOME` 变成 `C:Userszhouy`，于是 emulator 根本没启动，而等待脚本在等一个
  不存在的设备等了 10 分钟。**要用变量就把脚本写成文件再 `wsl -- bash /tmp/x.sh`**，不要内联。
  同理 `| tail -20` 这类管道也会被 pwsh 抢走，要放进脚本里。

- `scripts/verify-daily.js` 对 linux 一律跳过 Android 阶段（历史上这台机器没有 SDK）。现在 SDK 有了，
  这个判断可以改成按 SDK 是否可用，属独立改动。

- `architecture/modules.json` 没有收录 `device/` 包，所以 `npm run scope` 对这些改动报"未归属功能"。

---

# 第三步：settle 的结束原因进 trace（2026-11-28）

本节在动码前写出（§3）。

## 15. 为什么

前两步的实际效果目前完全无法观察：`settleAfterAction()` 丢掉了 `DeviceSettle.settle` 的返回值，所以没人
知道生产路径上到底走的是哪条分支。没有这个分布，"settle 有没有用"这个问题无法回答：

| 看到什么 | 说明什么 |
| --- | --- |
| `CAP` 占九成 | settle 几乎没生效，等于白改 |
| `CAP` 多且 `sawBusy` 为真 | 页面真的在加载，等到 cap 是对的 |
| `CAP` 多但 `sawTruncated` 为真 | 读树一直失败，采样端形同不存在 |
| `STABLE` 占多数 | 采样端在起作用，这是期望的 |
| `ANIMATED` 频繁 | 800 ms 阈值可能把加载误判成动画 |

所以只记一个枚举不够——`CAP` 的三种原因必须能分开。`DeviceSettle.settle` 的返回类型因此从
`DeviceSettled` 改成 `DeviceSettleOutcome`（带 `how` / `ms` / `samples` / `sawBusy` / `sawTruncated`）。

## 16. 执行链路

```
execute(arguments) 的动作收尾
  → settleAfterAction() : DeviceSettleOutcome
      → DeviceSettle.settle(...) 循环中累计 samples / sawBusy / sawTruncated
  → LoopTrace.emit("device.settle", {action, how, ms, samples, sawBusy, sawTruncated})
      → LoopTrace.record → 队列 → IO 线程 → traces/<runId>/events.jsonl
```

## 17. 审计边界与停止条件

- **(a) 共享状态**：无新增。`DeviceSettleOutcome` 是纯返回值。
- **(b) 异常**：`LoopTrace.emit` 第一行 `captureScope() ?: return`，没有 trace scope 就静默返回；
  内部 `enqueue` 的异常由它自己的 worker catch 并计入 `errors`。因此 trace 失败不会影响动作结果。
  这一点必须保持：settle 的 trace 是诊断，不是业务。
- **(c) 契约**：`device.settle` 是新增事件类型。`scripts/eval-loop-traces.js` 的 `inspectTrace()` 只统计它
  关心的事件（`model.request.started`、`tool.dispatch` 等）并对未知类型无反应，所以新事件不会破坏既有
  trace 评分。**核对点**：确认 `inspectTrace` 不会因为未知 `type` 抛错或把它算进 `unknownEffects`。
- **停止条件**：到 `LoopTrace.emit` 为止。trace 的归一化、落盘、限额与脱敏由 `LoopTrace` 自己的测试和
  `docs/android-unified-loop-20261028.md` 的既有纪律覆盖；本步不改 trace 的任何写入路径。
- **trace 纪律**：缺数据写 null 不写 0。本步所有字段在 settle 返回时都有确定值，不存在"未知"，所以不涉及。

## 18. 结果

`DeviceSettle.settle` 的返回类型改为 `DeviceSettleOutcome(how, ms, samples, sawBusy, sawTruncated)`，
调用处 emit `device.settle`：

```json
{"action":"tap","how":"stable","ms":312,"samples":3,"sawBusy":false,"sawTruncated":false,"capMs":650}
```

`capMs` 一起记下来，是为了日后用 debug 广播切换 `settleRule` 做 A/B 时，trace 本身能说明那一轮跑的是哪套参数。

核对点已验证：`scripts/eval-loop-traces.js` 的 `inspectTrace()` 全部用 `filter(row => row.type === '…')`
精确匹配它关心的事件，`unknownEffects` 只看 `tool.result` 的 `effectState`，所以新增事件类型既不会抛错也不会
被算进任何既有指标。

JVM 391/391（第二步后 387，本步新增 4：CAP 的三种原因各一个、以及"没采样时 samples 为 0"和"outcome 带着
等待时长"）。`node scripts/android.mjs check` 全绿。

**仍然未实测**：这一步只是把仪表装上，还没有读数。要读数必须在模拟器上跑真实任务（需要真实模型凭据）。

---

# 第四步：让评测能在这台模拟器上跑真实任务（2026-11-28）

本节在动码前写出（§3）。属测试基础设施，不改产品代码路径。

## 19. 问题与链路

`MobileTaskBenchmarkTest` 要求 `app.repository.credential("bedrock-opus-smoke").length >= 20`，而凭据库
（`data/Storage.kt:29` 的 `melo.credentials` SharedPreferences + `melo.android.credentials.v1` 这个 Android
Keystore alias）是**加密**的，所以 adb 写不进去，只能由 app 自己写。

凭据也不允许出现在源码、命令参数、输出或 fixture 里（本仓既有纪律，见
`docs/android-browser-cache-evaluation-20261027.md` §Method）。因此唯一干净的通道是"推文件 → app 内部读文件
→ 写 Keystore → 删文件"：

```
adb push <本机 key 文件> /data/local/tmp/melo-bench.key
  → BenchCredentialSetup（androidTest，新增）
      读 /data/local/tmp/melo-bench.key
      文件格式是 "<key 名>:<key>"，只取冒号后那段（真正的 Bedrock key 以 ABSK 开头）
      → repository.saveCredential("bedrock-opus-smoke", key)
          → Storage.CredentialVault.set → Keystore 加密 → melo.credentials
adb shell rm /data/local/tmp/melo-bench.key
adb emu avd snapshot save bench      # 凭据进快照，以后恢复即有
```

`BenchCredentialSetup` 用 `assumeTrue(file.exists())` 守卫，所以在没有推 key 的机器（含 CI）上自动跳过，
不会变成一个必然失败的测试。

同时把 benchmark 的模型改成**可配、默认 Sonnet 5.5**（`args.getString("model") ?: "us.anthropic.claude-sonnet-5-5"`）。
原来写死 `us.anthropic.claude-opus-5-5`；用户要求用便宜模型。连接 id 仍是 `bedrock-opus-smoke`（历史遗留，
只是个标识，改它会牵动已存凭据），但 `name` 字段改成带实际 model，免得报告里误导。

**已验证的外部事实**（`/tmp/bedrock-probe3.sh`，只打印状态码）：该 key 对
`bedrock-runtime.us-west-2.amazonaws.com/anthropic/v1/messages` 在 `x-api-key` 与
`Authorization: Bearer` 两种头下都返回 200，`us.anthropic.claude-sonnet-5-5` /
`global.anthropic.claude-sonnet-5-5` / `us.anthropic.claude-opus-5-5` 三个 model id 都可用。
Melo 的 `network/ModelClient.kt:71` 对 `protocol == "anthropic"` 发 `x-api-key`，**因此模型客户端不需要改**。

## 20. 审计边界与停止条件

- **(a) 共享状态**：`BenchCredentialSetup` 写 `melo.credentials` 里一个条目。它与产品代码共享同一个 vault，
  所以必须只写 benchmark 专用的 id，不得碰其它条目。`saveCredential` 是按 id 覆盖，不清空其它项。
- **(b) 异常**：`assumeTrue` 跳过而不是失败；key 过短时 `check` 失败并停，不写入半截凭据。
- **(c) 契约**：不改任何 `shared/protocol`、工具 schema 或 trace 事件。`MobileTaskBenchmarkTest` 的报告
  JSON 多一个 `model` 字段（host 侧目前无消费者，见 §14 的已知缺口）。
- **停止条件**：到 `repository.saveCredential` 为止——vault 的加密与持久化由 `Storage.kt` 既有实现负责，
  本步不改它。不进入 `ModelClient`，因为认证头已由上面的外部探测确认可用。
- **密钥纪律**：key 不写进源码、不进 gradle 参数、不进 trace、不进任何 commit。设备上的临时文件用完即删。
  本文与 commit message 只记录"格式是 name:key，真正的 key 以 ABSK 开头"这类结构事实。

## 21. 第一个真实读数（2026-11-28 03:45）

`case=settings_search entry=device`，Sonnet 5.5，真实 Bedrock 调用，模拟器 `Melo_Benchmark_36`。
两次尝试都 `achieved` 且 `visibleGoalVerified=true`，wall 14,716 ms 与 11,368 ms，模型调用 5 次与 4 次。

`device.settle` 分布：

```
{no_change: 4, quiet: 1, stable: 1}

action        how          ms   samples  sawBusy  sawTruncated
intent        no_change   604        0    false    false
tap           no_change   619        0    false    false
type_text     quiet       638        1    false    false
intent        no_change   601        0    false    false
tap           no_change   611        0    false    false
type_text     stable      388        2    false    false

n=6  min=388  median=611  max=638  total=3,461 ms
固定 delay(650) 同样 6 步 = 3,900 ms   →  省 439 ms
```

### 这些数字说明什么

1. **收益远小于预期**。6 步省 439 ms，而任务总耗时 11–15 秒，settle 占不到 4 %。这与 Melo 自己
   11-14 的结论一致（"一步里宿主占约 1 秒，其余 4 至 6 秒在等模型"），但本次移植前没有人量过这 1 秒里
   settle 占多少。现在知道了：很少。

2. **`no_change` 占 4/6，是本次最重要的发现**。`intent` 与 `tap` 之后 600 ms 内**没有任何计数事件**，
   可是这两个动作显然生效了（任务成功）。原因在 `onAccessibilityEvent` 的过滤：

   ```kotlin
   if (event?.windowId == windowId && event.eventType in setOf(...))
   ```

   只认**当前被观察窗口**的事件。`intent` 打开新 App、`tap` 触发页面跳转时，新窗口的 id 不等于
   `windowId`，事件被丢弃 → 看起来"什么都没发生" → 等满 `firstEventMs` 才退出。
   **所以 settle 在最常见的两类动作上几乎没起作用，只是把 650 换成了 600。**

3. **`stable` 那次是采样端真正起效**：388 ms，2 次采样，比 650 省 262 ms。机制本身是对的。

4. **`sawBusy` / `sawTruncated` 全 false**：读树没失败过，也没遇到加载指示。那两条保护在这个任务上没被
   触发，也没造成额外开销（`no_change` 的 `samples=0` 说明没有事件时根本不采样）。

### 由此得出的下一步（优先级已改）

修 `windowId` 过滤的收益（4/6 的动作从 600 ms 降到可能 150–300 ms，对 11 秒任务约 10 %）**大于**继续调
`capMs`。但它要动 `generation` 的语义，而 `generation` 同时服务 `stale_screen` 判定——正是前两步刻意没碰
的地方。现在有数据支撑，值得单独一轮。

更重要的是：既然 settle 只占 4 %，**Speculation（提前起算）与 Reasoning 回传才是大头**，它们直接作用于
那 4–6 秒的模型往返。本次评测的首要价值就是纠正了这个优先级。

## 22. 跑一次评测的实际步骤（四个坑都在这里）

```bash
# 1. 启动模拟器（必须放在常驻 shell 里，见 §14 坑 2）
# 2. 装两个 APK，并且之后不要用 gradle 的 connectedAndroidTest
adb install -r -g app/build/outputs/apk/debug/app-debug.apk
adb install -r    app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
# 3. 写入凭据与连接
adb shell mkdir -p /sdcard/Android/data/com.melo.android/files
adb push <key 文件> /sdcard/Android/data/com.melo.android/files/melo-bench.key
adb shell am instrument -w -e class com.melo.android.BenchCredentialSetup \
  -e benchCredential true com.melo.android.test/androidx.test.runner.AndroidJUnitRunner
adb shell rm /sdcard/Android/data/com.melo.android/files/melo-bench.key
# 4. 清空无障碍设置，让 benchmark 自己启用
adb shell settings delete secure enabled_accessibility_services
adb shell settings put secure accessibility_enabled 0
# 5. 跑
adb shell am instrument -w -e class com.melo.android.MobileTaskBenchmarkTest \
  -e mobileBenchmark true -e case settings_search -e entry device \
  com.melo.android.test/androidx.test.runner.AndroidJUnitRunner
# 6. 读报告与 trace（glob 在 run-as 的 sh 里不展开，要逐个目录 cat）
adb shell run-as com.melo.android cat /data/data/com.melo.android/files/mobile-benchmark-<case>-<entry>.json
```

四个必须知道的坑：

1. **AGP 的 `connectedAndroidTest` 跑完会卸载两个 APK**，凭据随 app 数据一起消失，所以一次运行存的凭据
   下一次读不到。必须用 `am instrument`。（这正是 OpenPhoneUse 的 `bench/run.py` 全程用 adb 的原因。）
2. **`/data/local/tmp` 属于 shell 用户，app 进程读不到**。key 要推到 app 的外部私有目录
   （`/sdcard/Android/data/<pkg>/files/`）。第一版推到 `/data/local/tmp` 导致 `assumeTrue` 静默跳过，
   凭据根本没写入——这也是为什么 `BenchCredentialSetup` 现在用显式 opt-in 而不是静默 skip。
3. **`saveConnection(conn, null)` 只能更新已存在的连接**：`Repository.connectionKey` 在
   `settings.connections` 里找不到该 id 时直接返回 `""`，校验随即报"缺少本机 API 凭证"。所以 setup 必须
   同时建连接。原来的模拟器上是有人在 app 里手工配过一次。
4. **不要提前开无障碍**。benchmark 靠它自己那次 `settings put` 的**变化**触发系统 bind；若设置里已经有
   该服务，写入是 no-op，什么都不会 bind，而 `am instrument` 刚把持有服务的进程 force-stop 了，于是它等
   `DeviceAccess.service` 等满 15 秒。跑之前要 `settings delete`。
   （另外：反复 force-stop 会让系统把服务标成 `Crashed services` 并把 `accessibility_enabled` 置 0，
   此时要先清空设置再重新启用才能恢复。）

### 浏览器类任务还跑不了

`browser_*` 与 `local_search` 需要 host 上的静态页（8892/8893），由 `scripts/android.mjs` 启动；本次只跑了
`settings_search`（不需要 host server）。`navigation_fixture` 需要 debug fixture Activity，未验证。

---

# 第五步（已回退）：放宽 settle 的事件过滤 — 实测退步，留作记录

**结论：方向正确但漏了一层，实测净 +138 ms，代码已回退（2026-11-28 04:10）。** 本节保留根因与数据，
因为这是用实测买来的知识，下一次动这里的人不必重走。

## 23. 根因（这部分仍然成立）

`onAccessibilityEvent` 用一个条件同时喂两个用途不同的东西：

```kotlin
// Background windows / our stop overlay must not invalidate the observed app.
if (event?.windowId == windowId && event.eventType in setOf(
        TYPE_WINDOW_CONTENT_CHANGED, TYPE_VIEW_SCROLLED, TYPE_VIEW_TEXT_CHANGED)) {
    generation++                    // (1) stale-screen 判定
    if (!animation.onEvent(...)) lastEventAt = now   // (2) settle 的"有没有活动"
}
```

那条注释解释的是 **(1)**：被观察窗口之外的变化不该让 `screen_id` 失效。这个理由完全正确。

但 **(2)** 继承了同一套过滤，于是 `intent` 打开新 App、`tap` 触发页面跳转时，新窗口的 id ≠ `windowId`
→ 事件被丢；而且 `TYPE_WINDOW_STATE_CHANGED`（新页面到达的那个事件）**根本不在类型集合里**。双重过滤
的结果就是"动作明显生效，但 settle 看到一片死寂"，走 `NO_CHANGE` 等满 `firstEventMs`。这解释了 §21 读数
里那 4 次 `no_change`。

## 24. 试过的改法

新增纯逻辑 `DeviceActivityFilter.counts(ownPackage, eventPackage, eventType)`：`generation` 一行不动，
只放宽 (2) —— 接受 `WINDOW_STATE_CHANGED` / `WINDOWS_CHANGED` 并取消窗口限制，排除 Melo 自己的包。
JVM 396/396 通过（新增 5 项）。

## 25. 实测结果：净退步

同一个 `settings_search`，同一台模拟器，改动前后各两个 attempt：

```
            改动前                      改动后
intent      no_change 604              cap       770   ← sawTruncated=true
tap         no_change 619              stable    477   ← 改善 142 ms
type_text   quiet     638              quiet     650
              1861 ms                    1897 ms

intent      no_change 601              no_change 609
tap         no_change 611              stable    442   ← 改善 169 ms
type_text   stable    388              cap       651   ← 退步 263 ms
              1600 ms                    1702 ms

            合计 3461 ms               合计 3599 ms      净 +138 ms
```

### 两个退步各有具体原因

1. **`intent` 之后 `sawTruncated=true`**：新 App 正在启动时读节点树失败，样本按设计不被采信，于是只能
   等到 cap（770 ms）。放宽过滤让 settle 开始采样，但采到的全是不可用的样本——比原来直接走
   `no_change`（600 ms）更慢。
2. **`type_text` 从 388 ms 退到 651 ms**：极可能是**输入法窗口**的事件现在也计入了。OpenPhoneUse 有一层
   `IdleWaiter.ignoredWindows`（状态栏、导航栏、**键盘**），由服务维护并在判定里排除；本次没有抄这一层。

### 下次要做的

补 `ignoredWindows`（至少排除 `TYPE_INPUT_METHOD` 与系统栏窗口），并让"新 App 启动期间读树失败"直接
走早退而不是耗到 cap。两项都做完再测，有净收益才留。

### 这件事本身的价值

上一轮的判断是"没有评测就是在凭机制推演赌"。这一步就是那个赌：机制推演完全合理、单元测试全绿、
JVM 396 项通过，**但真实设备上是退步**。如果没有这次 benchmark，它会以"修复了 4/6 的 no_change"的名义
进入 PROGRESS 并装到手机上。样本量很小（每种动作 2 次）不足以定论细节，但"没有净收益"这个结论足够
支撑回退。








