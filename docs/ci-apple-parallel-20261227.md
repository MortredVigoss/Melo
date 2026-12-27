# 本机 Apple 补验并行验证

## 修改前的执行链与反例

基线为 3ed4b469。此前 run-Zp3vxt 的 771 个 JS 文件集成花费 504.6 秒，完成 Apple 后 932.392 秒。两条 UI 流程共 376.502 秒，通用构建 47.807 秒。上次云端首轮 Android 的选项切换失败，当前验证不改变其结论。

* `npm test -- --base` 经 verify-daily、test-stages、test-stage-runner 分批执行。ci-apple-receipt 的 beginApple 在集成前按源码与基准登记 pending，finishApple 原来在所有阶段后依次构建、核对 Mac、运行两台独立模拟器、验收并保存。ci-apple-pre-push 只读取本机最终回执，远端核对基准、提交、树和选组。本轮保留这些边界，不改推送和云端。
* F04、F09。仅有适用的 Apple UI 选组、本机真实集成、取得机器锁及容量充足时才提前。Swift 和 Android 阶段保持原先顺序。先编译，再让 JS 与 UI 重叠。每个测试使用新模拟器、证书及回环服务，方法内保留冷启动，两个方法串行共用同轮编译目录，不能借别轮文件。
* F10、F13。先完成两组检查、退出回收、核对源码和尝试身份，再写成功记录。并发写报告不能互相覆盖。预检失败、主路失败、UI 失败、复测、取消、指纹改变或较新尝试均不得签发。既有超时、断言、Linux 专用跳过规则不变。
* 使用独立检出的相同 48 个 JS 文件、设置浏览器验收、通用 iOS 构建和两条 UI 做定向串行与并行比较。只用临时测试目录，保留数值与失败证据，不向 GitHub 写入专项结果。检测机制改动按规范运行快查及定向测试，不重复全量集成，不推送、不安装真机、不调用付费模型。
* 首次并行实测有一个文件用了 96.386 秒。追加同输入、2 个重任务的对照，检查总耗时和最慢文件。通过本次编译临时目录的生命周期让 test-pool 在两边都活跃时限制重任务，UI 回收后恢复正常上限。不能增加手动配置的更低上限，也不能把路径传给被测产品。测试覆盖重叠起止、纯 JS 和已有限流。

## 调度与实际结果

采用并行、最多两个重任务。仅限已启用回执的 Mac 上的正常基准集成，且存在 UI 流程与 JS 回归、已拿到本机测试锁、无平台缺项。用本机开跑前初始负载扣除已忙的核数和 JS 池的位置数。保守要求内存至少 16 GiB，扣除后还留两个核的位置。达不到就走串行，也可设置 `MELO_APPLE_SERIAL=1` 强制串行。阈值取自此次实测机器，未对其他硬件校准。

| 相同输入，单位为秒 | 原串行 | 并行最多 3 个重任务 | 并行最多 2 个重任务 |
|---|---:|---:|---:|
| 整组实际用时 | 607.716 | 505.333 | **481.309** |
| 相对原串行少等 | 0 | 102.383 | **126.407** |
| 通用模拟器构建 | 48.160 | 45.808 | 47.513 |
| UI 编译及两次独立运行 | 376.471 | 458.434 | 432.747 |
| UI 回执核验 | 0.391 | 0.422 | 0.383 |
| JS 测试池 | 148.096 | 264.264 | 300.789 |
| 设置页浏览器验收 | 34.594 | 42.017 | 40.506 |
| UI 和 JS、设置页同时执行 | 0 | 306.280 | 341.294 |
| 最慢的 JS 文件 | 34.421 | 96.386 | 66.973 |

整组墙钟按第一次调度至全部完成计，包括调度间隙。重叠按实际执行区间求交。第三组总耗时下降 20.8%，但 JS 回归本身多用 152.693 秒。原串行在每个 UI 脚本内部执行构建；新版用 `--prepare` 单独构建一次，用 `--prepared --only <方法>` 在两台全新模拟器上顺序执行。UI 用时一行包含编译。只有运行中的 UI 与 JS 重叠，避免在计时测试旁边做新的 Xcode 编译。脚本默认方式和 GitHub 工作流不变。

本机 10 核 M5、16 GiB、iOS 26.4、iPhone 17 模拟器。按上表顺序各测一次，开始时一分钟负载分别为 2.42、4.64、4.65。并行组开跑前分别等待 112.031 秒和 80.022 秒让负载消退，未计入单轮时间。三组均为 4 个 JS 位置，22 个重文件、26 个轻文件，473 项中 472 通过，1 项仅适用于 Linux，0 失败。每组均通过设置页验收、两条 UI 和 9 次回环认证。三组均使用相同应用与用例。运行时长受本机其他负载、编译缓存和模拟器启动影响。

### 复核方法和边界

* 从产品根目录的 3ed4b469 建独立检出，在全新临时目录运行。专项保存在 `.tmp/ci-apple-parallel-1227/bench/`，串行、并行 3、并行 2 分别为 `run-P9LMeH`、`run-WHaz8H`、`run-lf2yA2`。同名 serial、parallel、limited 的 JSON 保存起止与清单，files.json 可逐文件核对。旧检出回收后按目录末级名称查找日志和结果包。
* 专项使用 `node scripts/run-focused-tests.js` 运行 desktop-ui/e2e 全部浏览器、src/testSupport/e2e、src/safety 顶层测试和 phase2a.fileTools、native-shutdown、desktop-server-lifecycle、reminderNotice.http。随后用 `node scripts/verify-settings-design.mjs` 验收设置页。基线串接原无签名构建、原两个 UI 单项和 check-ui-receipts.py；候选实跑 startIOS、同一组桌面检查和 join。为控制变量，分组明确设置 `MELO_TEST_HEAVY_MAX`。第三组 JS 先于 UI 完成。正式调度在 UI 完成后恢复池容量，这条路径单独通过定向测试。
* 变更扩大到 771 个 JS 测试文件，按规范运行 `node scripts/check-quick.js` 9 项通过，以及 `node scripts/run-focused-tests.js scripts/ci-apple-receipt.test.js scripts/ci-test-plan.test.js scripts/test-stage-runner.test.js scripts/test-pool.test.js scripts/test-run-guards.test.js scripts/test-plan.test.js scripts/test-impact.test.js scripts/review-evidence.test.js scripts/test-tap-summary.test.js`。首次一项失败，原因是新增夹具触发了仓库文件名引用识别；改用临时仓库私有排除规则后，33 项复查及上述 88 项回归通过，无跳过。另用模拟设备执行准备与取消清理反例 8 项。计数间有重叠，不累加。
* 未重跑整套基准集成、未上传回执、未推送及触发 GitHub。专项没有测量完整 Swift、Android 和全部 JS 与 iOS 的总时长，不能从此表直接推导端到端节省或云端费用。上轮 Android 云端失败及后续本机复查仍以原记录为准。
