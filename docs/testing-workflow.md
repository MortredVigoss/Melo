# Melo 日常检测与发布规则

本规则适用于 Codex、Claude、其他代理和人工开发者。2026-10-20 按用户要求实施：先保证关联测试不遗漏，再按改动范围检测；禁止为了让数字变小而删除用例、跳过失败或削弱断言。

日常开发只需读「两档节奏」的表格和「每次改动怎么做」，其余章节在修改检测系统、发布或 `git pp` 时查阅。

## 两档节奏（2026-10-24 起，用户拍板：改什么都要 4500 个测试太慢太贵）

| 档 | 什么时候 | 命令 | 选测规则 | 证明什么 |
| --- | --- | --- | --- | --- |
| **快速档** | 一处改动完成后跑一次，不在每个小步骤重跑 | `npm test -- --files <本任务全部改动文件>`（`--files` 默认即快速档） | 直接相关的测试（导入改动文件的、读取其源码的；没有测试直接导入时，沿导入方逐层上溯到第一层有测试的；这些测试都不在同目录时，再补上溯途中的同目录测试；与它同名的测试）+ 界面改动的所属界面组 + 跨端契约；**受保护边界**（状态、持久化、安全、审批、能力权限、工具执行与注册、共享协议与核心、手机同步）再加同目录全部测试；**公共运行边界**（状态、权限、执行核心、共享协议、config / server / openai）再加**所有启动真实服务的 HTTP / 浏览器测试**（从测试源码里检测 `src/server.js`，不是手工名单）；功能地图过期 / 登记不完整 → 只跑预检并立刻失败（先 `npm run generate:module-map`），不再用 4500 个测试替代修地图 | 本次改动的影响面；输出里带 `⚠ 快速档结果不代表共享树` |
| **集成档** | 一批改动合并前跑**一次**。走 PR 时由 CI 执行，本地不重复，合并不等它跑完（见[开发规范](../MELO_DEVELOPMENT_STANDARD.md) §5）；不经 PR 直接推送或用户要求 `git pp` 时在本地跑 | `npm test -- --base <该批开始前的提交>`（`git pp` 用上游提交）、无参数 `npm test`、`npm test -- --all`；或 `npm test -- --files … --full` | 2026-10-20 的完整规则：公共 / 未知边界、地图过期、动态依赖无法确定一律扩大到全部 | 共享树在这一批改动后仍成立 |
| **完整验证** | 完整验证 | `npm run test:full` | 全部测试、容器隔离、构建及夹具冒烟；不安装正式应用 | 完整验证通过 |
| **发布档** | 明确授权发版 | `npm run release:verify` | 完整验证后安装及正式启动检查；前置检查必须全部 GREEN | 可发布 |

2026-12-22 按用户要求再次收窄快速档：最近 300 次提交里有 195 次改了代码，按测试源码静态计数，收窄前快速档选中的用例中位数是 2,415 条（全部 5,375 条），收窄后是 512 条；单独改一个源码文件时，中位数从 1,407 条降到 88 条。这些数字只含 JS 用例，Swift 套件和设置浏览器验收的选择没有变。隔着两层以上导入的测试、所属功能里不直接相关的测试，以及动态导入目标无法确定的测试，只在集成档运行。

两档永远不替代彼此：快速档窄是为了快，集成档全是为了兜底"改 A 顺手弄坏 B"。门禁自身（`scripts/test-*.js`、`run-test-pool.js`、`verify-daily.js`、`verify-red-green.js`、`run-unit-tests.js`、`check-syntax.js`、Swift 测试运行器、CI 工作流）和删除 / 改名在两档都扩大到全部。功能地图没登记的路径只在集成档扩大；快速档按「选择范围的规则」里"功能地图没登记的文件"一行选测（2026-11-14：此前有记录的 122 次快速档里 76 次因此跑了全量）。`--quick` 可对 `--base` 范围使用快速档（只在排查时用）；`--all` 永远是集成档。

**机器守卫**：同一台机器同一时刻只跑一套（`os.tmpdir()/melo-test-runner.lock`，等待至多 10 分钟，死进程留下的锁自动接手）；1 分钟负载高于 1.5 × 核数时先等（至多 5 分钟）再开始，等完仍高会照常跑并写明。`MELO_TEST_LOCK_WAIT_MS` / `MELO_TEST_LOAD_MAX` / `MELO_TEST_LOAD_WAIT_MS` 可调；`MELO_TEST_NESTED=1`（门禁自己的夹具、CI）跳过守卫。

**超时类失败的一次隔离复测**：JS 阶段失败且**全部**失败都是超时类（Node `testTimeoutFailure`、错误文本含 timeout / ETIMEDOUT、或由测试自身定时器触发的拒绝——浏览器测试的 15 秒服务启动守卫就是这种）时，把这些文件串行（并发 1）复测一次，记为独立阶段「JS 隔离复测」并写进 `summary.json` 的 `flaky`。任何一个真实失败（断言、异常、文件崩溃）→ 不复测、直接红。`MELO_TEST_NO_RERUN=1` 关闭复测。这不是重试到绿，而是把"负载把它打红"和"代码把它打红"分开记账；报告里必须写出复测过的文件。

**平台限制（2026-10-26）**：`--platform darwin|linux`（默认按运行机器，`MELO_TEST_PLATFORM` 可覆盖）。Linux 没有 Xcode 和 JDK，Swift 与 Android 阶段会打印"本平台不执行"并写进 `summary.json` 的 `platform.skipped`，不计通过、不计失败。隔离开发容器里的 `npm test` 自动走 linux 模式，所以容器里的绿只代表 JS / 浏览器 / 渲染预检，**不是 Mac / iPhone / Android 验收**；这些阶段在 PR 和汇报中列为未验，不阻挡合并。

**浏览器测试用哪个浏览器（2026-12-25）**：依次用 `MELO_TEST_CHROME`、本机的 Google Chrome、`node scripts/install-test-browser.js` 装的测试浏览器。Linux 云端没有 Chrome 时先运行一次这个脚本（只支持 x64，从 npm 下载约 76 MB，放在 `~/.cache/melo/test-browser/`，不进依赖和应用）。它是无界面的 Chromium 158，和真实 Chrome 略有差别：版本比 CI 的旧一版，没有内置的 PDF 查看器，图形由软件渲染。一个浏览器都没有时，浏览器测试写明“没跑”并记进 `summary.json` 的 `browserNotRun`，不算通过也不算失败；GitHub 上直接报错。

**给代理读的摘要**：每次运行在 `.tmp/test-runs/run-*/summary.json` 写入档位、基准、选测数 / 总数、各阶段退出码与日志路径、JS 通过 / 失败 / 取消数、失败测试一行一个（类别 + 文件:行 + 名称 + 首行错误 + 期望值与实际值）、复测记录、锁等待与负载。终端末尾打印摘要路径；失败时直接列出失败行。代理不要去读几万行 TAP 日志，看 `summary.json` 和阶段日志尾部即可。

## 每次改动怎么做

1. 按 [AGENTS.md](../AGENTS.md) 接手，看实际 diff，确认本任务文件及其他线程 WIP。
2. `npm run scope -- <文件...>` 显示选组策略、功能、跨端和隐式依赖说明。只想看会选中哪些测试时用 `npm run test:plan -- --files <本任务文件...>`，不必每次先跑。
3. 一处改动完成后运行一次 `npm test -- --files <本任务文件...>`。改动过程中只用 `node scripts/run-focused-tests.js <测试文件...>` 复测相关文件。必须列出本任务全部运行时、测试、生成物、配置及文档改动，不可只挑修改过的测试文件冒充功能验收。新增 / 改名 / 删除也须包含。
4. 一批功能完成后开 PR，由 CI 跑一次集成档，失败时只读失败行并在本地复测对应文件。不经 PR 直接推送，或用户要求 `git pp` 时，在本地运行一次 `npm test -- --base <该批开始前的提交>`，`git pp` 的基准见下文。计划显示已扩大到全部时（检测机制、删除、改名），本地只跑 `node scripts/check-quick.js` 和直接相关的测试文件，全量留给 CI。
5. 记录基准、选组原因、实际通过 / 失败 / 跳过及未验证层级；同步总览、短进度与 `npm run progress:codex`。日常、真实模型、实体设备和完整发布验收分别报告。

| 命令 | 含义 |
| --- | --- |
| `npm run test:plan -- --files ...` | 只生成任务计划，不执行测试 |
| `npm test -- --files ...` | **快速档**：明确任务范围的影响面；不表示整个共享树已验收 |
| `npm test -- --files ... --full` | 对同一任务范围强制集成档（公共边界扩大到全部） |
| `npm test -- --base <ref> --quick` | 对一段范围用快速档，仅供排查 |
| `npm test` | HEAD 到工作树的全部暂存 / 未暂存 / 未跟踪 / 删除；干净树检查最近提交 |
| `npm test -- --base <ref>` | 指定 ref 到当前工作树，包含其他线程与未跟踪改动 |
| `npm test -- --all` | 强制完整日常检查，含 Android check、Swift、渲染、JS 与设置浏览器。平台不支持项单列，不安装应用 |
| `npm run test:unit` | 自动发现全部 JS；隔离 `MELO_HOME` |
| `npm run test:tts`、`test:memory`、`test:ui` 等 29 个聚焦命令 | 只跑命令里列出的文件：经 `scripts/run-focused-tests.js` 在临时 `MELO_HOME` 里走同一个测试池，跑完删除该目录；列出的文件或通配匹配不到任何文件时直接失败。2026-11-14 之前它们是直接执行的 `node --test`（两次把夹具写进正式数据目录的事故都由此而来），现在 `package.json` 里不允许再出现这种写法（`scripts/run-focused-tests.test.js` 把关） |
| `npm run test:ios` | 独立运行全部手机 JS、资源一致性与 Swift |
| `python3 ios/scripts/test.py --suite EditDraftTests` | 单独调试指定 Swift 组；可重复 `--suite`；仍做手机 JS 与资源检查 |
| `npm run test:full` / `npm run verify:red-green` | 完整验证：全 JS、浏览器、手机检查、容器隔离、语法、打包与夹具冒烟；不安装正式应用。安装与正式启动改用明确的 `npm run release:verify` |

报告中 `planned` 列出本平台计划，`stages` 给出实际执行及退出码，`notRun` 列出因失败没运行的后续阶段，`platform.skipped` 列出平台不支持项。

`--files`、`--base`、`--all` 互斥，未知选项、缺少参数、仓库外路径或无效基准直接失败。没有自动挑选“属于当前代理”的 Git 改动；共享文件混合修改时任务检查仍基于磁盘上的实际组合内容。需要精确归属时用隔离副本或工作树，并明确证据边界。

## Git PP 如何认定验证范围

[评审标准](../EVALUATION.md)的两阶段都读取本地 `.tmp/test-runs/run-*/summary.json`。日常选组、退出条件和测试锁不变。测试前后按路径、执行位、文件类型和 Git 内容标识计算源码清单 SHA-256，排队后再核对一次。正常的提交前验证只要与最终候选内容相同就可以使用。省略测试回执、无指纹的历史结果或只给通过数无法取得实测分。审查过程不会自动启动额外测试或重试。

- 验证待推范围时，可用 `npm test -- --base <上游完整提交号>` 在候选代码上做集成。待推包含此前多批提交时，最近一批的局部基线不能单独证明整批。使用 `npm test -- --all` 时必须全选，含 Swift、Android 完整构建、生成器、渲染与设置浏览器等阶段，才可跨基线复用。单改审查标准、开发规范等日常只做文档检查但影响审查的文件时也可使用完整日常回归。
- 普通交接、根 README.md 和 docs 下的 Markdown 不进入源码指纹。AGENTS.md、CLAUDE.md、EVALUATION.md、测试和未跟踪源码都参与。混合工作树与候选不一致时，用已隔离的相同候选做验证并保留对应回执，勿清除其他线程的改动。遇到不支持的文件类型、非 Git 检出或源码快照失败，日常测试仍正常报告自身结果，不能给候选记通过。
- 检查计划、各阶段返回值、测试通过数、取消、跳过、未运行和实际涉及的平台。只有完全通过的匹配回执可以解除同源码的失败。隔离复测通过仍保留异常，不充作无条件通过证明。量化仅覆盖可信本地测试器记录的工程结果，不是签名证明，不能保证机器上的回执没有被人改写。
- 评审回执位于 `.tmp/git-pp/run-*/`。pre.json 与 post.json 包含阶段、版本、基线、候选、规则摘要、测试统计、逐项证据、分数及阻断原因，push.json 只在成功推送后生成。模型日志和临时 schema 不纳入版本库。仅对预审通过的提交执行一次明确推送。推前失败返回 1，已推送但复审失败返回 2，不自动重试、回滚或安装。

## 选择范围的规则

| 改动 | 默认检查 |
| --- | --- |
| 注册的纯说明文档 | 改动 Markdown 的相对链接 |
| 架构地图 / 注释、scope 等开发元数据 | 脚本测试与地图一致性，无产品浏览器 / Swift；快速档里架构地图与注释只查地图一致性 |
| 局部桌面页面 | 所属功能的整个 UI 测试组，加反向依赖、源码读取与桥接测试；公共 UI / 设置触发设置浏览器。公共 UI 在集成档加全部界面测试，快速档只加它自己的界面组和直接相关的测试 |
| 桌面独有 CSS | 所属界面组；不因在 desktop-ui 目录就触发手机 |
| 后端普通功能 | 集成档：整个所属功能组，加反向调用、动态 import、源码读取、共享契约相关测试。快速档：直接相关的测试加共享契约；没有任何测试经由导入覆盖到它时，回退到所属功能组（2026-12-22） |
| 手机场景资源 | JS 桥接 / 渲染与 manifest；不编译无关 Swift |
| Swift 文件 | 按真实编译输入选 suite；共享契约补对应测试；未纳入独立编译组的原生源码扩大 Swift |
| 桌面宠物 `desktop-pet/` | 整个 `desktop-pet` 测试组（`desktop-pet/tests/*.test.js`，CommonJS）加 `DesktopPet.swift` ↔ `main.cjs` 原生桥接测试；`node_modules/`、`runtime/`、皮肤动画与大肥鱼 WebM 是构建输入，不选测试。金冬天包与关键帧审计只在本机（`npm run import:pet-skin`）与发布 gate 校验，CI 没有这些媒体时 `winter-pack` 记为显式跳过 |
| Android 本地 `.kt` / 资源 `.xml` | JVM、Lint、Debug；Manifest、构建配置、Core 或混合平台集成仍跑 Release/R8 |
| Android 路径与其它文件一起改 | Android 阶段照常；其它文件按各自规则选测，不再因为"混合"退回全量（2026-11-14） |
| 已登记生成器的产物（例如 `ios/Melo/AgentCore/**`） | 该生成器的一致性检查；手机载入的产物再加全部 Swift 组。JS 选测由生成器的输入文件决定（2026-11-14） |
| `scripts/` 下不属于门禁的开发脚本 | 快速档：脚本测试组加引用它的测试；集成档仍按未知边界扩大（2026-11-14） |
| `scripts/verify-settings-design.mjs` | 快速档：运行设置浏览器验收本身加脚本测试组；集成档仍扩大（2026-11-14） |
| 功能地图没登记的文件（iPhone 工程文件与界面测试、`ios/scripts/*.py`、夹具、图片、桌面壳源码、Shell 脚本等） | 快速档：源码里提到它的路径或文件名的全部 JS 文件的直接测试、离它最近的含测试目录里的测试；`ios/` 下的再加全部 Swift 组。整批改动一个测试都没选中时仍扩大到全部。集成档不变，仍扩大（2026-11-14） |
| 仅现有 `.test.js` | 改动测试文件及语法；不能用它替代同时发生的产品改动 |
| 状态持久化、权限、执行核心、共享协议、依赖 / 构建 | 集成档：完整日常。快速档按「两档节奏」的受保护边界与公共运行边界选测 |
| 测试门禁自身 | 两档都是完整日常 |
| 删除 / 重命名、无法确认依赖、地图过期或登记不完整；集成档里的未知路径 | 明确说明原因并扩大；预检失败须修复，不能关掉检查 |

功能地图不是仅按目录取相邻测试。执行器使用当前源码构建反向依赖，补静态 import / re-export、字面量动态 import、URL 模块引用、生成器、服务映射、原生桥及源码读取边。集成档保留整功能组，并保守加入无法确定目标的动态读取方，不假装它没有依赖。遍历整个目录源码的测试没有静态导入边，登记在 `source-tests-directory-scan`，两档都会选中；新增这类测试时一并登记。

具体策略入口：`scripts/test-plan.js`、`scripts/test-impact.js`。依赖登记入口：`architecture/module-annotations.json`，生成结果 `architecture/modules.json`；增加路由、文件、跨功能依赖或源码读取测试后运行 `npm run generate:module-map`。新测试仍由 `scripts/test-discovery.js` 自动发现。不要把 `scope.focused` 提示或测试文件名猜测当成完整选择器。

纯说明文档采用明确名单及 `docs/**/*.md` / `docs/handoffs/**` / `docs/evidence/**`（回执与探针输出，没有代码或测试读取）；`desktop-ui/features/README.md`、`MELO_DEVELOPMENT_STANDARD.md` 与 `npm run progress:codex` 生成的 `codex.md` 已登记。运行时技能、人设、夹具 Markdown 和任意 JSON 不因此豁免。

## 执行顺序与去重

日常依次运行：语法 → 文档链接 → 合并前快查（仅 `--files`：审计清单不增加、生成文件没过期，约 2 秒，失败时写出修法）→ 生成器 / 地图预检 → 手机资源 manifest → Android 检查与选中的 Swift（两者同时跑）→ 剩余 JS → 相关设置浏览器。失败立即停止；资源过期应在昂贵测试之前报错。

2026-11-14 起的调度（只改顺序和并行度，不改跑哪些测试、断言和单测超时）：

- **Android 构建与 Swift 编译同批执行**（只在两者都要跑时才有单独的"Swift 编译"阶段）。两者互不读取对方的输入；一方失败时等另一方跑完、两条记录都写进摘要，再停。**Swift 测试在两者都结束后单独执行**（"Swift 回归"，直接用刚编译好的缓存）：2026-11-14 把整个 Swift 阶段和 Gradle 并排时，`AgentLoopTests.swift:817`（断言两个并发任务按创建顺序启动）在四次里失败了一次，而此前约七十次串行运行从未失败。JS 也不与编译器同时跑：编译器和真实浏览器 / 真实服务测试抢 CPU 正是以前超时的来源。
- **JS 回归走加权测试池**（`scripts/test-pool.js`，命令行 `scripts/run-test-pool.js`）。每个测试文件仍是一个独立的 `node --test --test-timeout=120000` 进程。启动真实浏览器或真实服务的文件算"重"（从测试源码识别：文件名 `*.browser.test.js`、import Playwright 或 `testChrome.js`、出现 `src/server.js`）。
  - **位置数看机器开跑前还剩多少余量**：`max(4, min(8, 核数 − 2 − 开跑前 1 分钟负载的整数部分))`。日常运行器把它在第一个阶段之前采到的负载传给测试池（`MELO_TEST_BASELINE_LOAD`），自己的 Swift / Android 编译不会把位置数压低；其它入口读当前负载。这台 10 核机器历史运行的开跑负载中位数是 4.0，所以平时是 4 个位置，空闲时最多 8 个。`MELO_TEST_CONCURRENCY` 指定时原样采用。
  - **重文件同时最多 3 个**（`MELO_TEST_HEAVY_MAX` 可指定）。重文件每个占"位置数 ÷ 4"，它们留下的位置给其余文件。2026-11-14 实测（4 个位置、机器负载 9–10、只跑 41 个重文件）：3 个并行 87 秒，2 个并行 111 秒，两次都全部通过。同一天的另一组实测：8 个位置、4 个浏览器测试并排、机器同时有别的负载时，`desktop-ui/executionTiming.browser.test.js` 超过了自己 45 秒的上限，`scripts/eval-loop-traces.test.js` 的落盘超过了写入时限；原来按文件名顺序的 4 并行只是偶尔出现 3–4 个浏览器并排。
- **顺序**：重的在前、上次耗时长的在前。上次每个文件的耗时存在 `.tmp/test-runs/file-times.json`（只影响顺序，没有这份文件时按文件名）。`summary.json` 的 `slowest` 列出本次最慢的 10 个文件。
- **编译缓存**：测试进程默认带 `NODE_COMPILE_CACHE=.tmp/node-compile-cache`（按文件内容寻址，改过的文件重新编译）；`MELO_TEST_NO_COMPILE_CACHE=1` 关闭。
- **Swift 先并行编译、再逐组执行**。一次 `swiftc` 只用一个核，38 个测试组里有 22 个编译几乎相同的二十多份源码；冷缓存时原来串行编译要九分钟。现在同时编译至多 `min(6, 核数 − 2)` 组（`MELO_SWIFT_COMPILE_JOBS` 可指定），缓存键、产物和执行顺序都不变。
- **语法检查**的并行进程数随核数取 4–8。

每项检查只有一个执行阶段：生成器测试从后续 JS 清单移除；两份 iOS JS 在 JS 阶段执行；manifest 在预检执行；后续 Python 只执行 Swift。发布流程仅在全部 JS 已成功时省去 Python 的重复 JS，失败时仍完整执行手机阶段。独立 `test:ios` 默认不省略任何检查。

Swift suite 的输入列表只在 `ios/scripts/test.py` 定义。`--list-suites` 返回实际编译输入，不运行测试、不调用编译器；JS 选择器读取该清单，不维护第二份容易过期的列表。显式的 `--skip-js` / `--skip-renderer` 只供已负责这些阶段的组合门禁使用，不能拿来回避失败。

## 缓存和扩大检查的边界

完整日志保存在 `.tmp/test-runs/run-*/`，`report.json` 列出每阶段命令、耗时、退出码与日志路径。终端只显示阶段结果和失败日志尾部，失败完整输出仍保留；不缓存通过结果；本地唯一的自动重试是 JS 阶段全部为超时类失败时记录在案的一次串行隔离复测（见「两档节奏」，真实失败不重试）、不吞掉非零退出码。

保留 Swift 编译缓存；键含源码、测试、编译命令、工具链、SDK 路径 / build version 与机器架构。缓存损坏重编译；编译和测试失败仍使检查失败。每次仍真实执行选定测试，不缓存“通过”结果。没有上次绿色就自动跳过的机制，也不将不同工作树、依赖或环境的旧结果算作本次成功。

默认日常按任务风险选择。只有公共 / 未知边界、检测基础设施改动或明确的集成 / 发布需要才扩大；局部失败后先复测受影响范围，再做该批集成，不无条件重新跑整个产品。完整发布 gate 保留，日常成功不能称已打包安装或真机验收。

## 修改检测系统本身的验收

必须覆盖已知 UI → 文件安全漏选、跨层反向调用、生成与源码读取边、共享契约、平台区分、Swift 输入、新文件 / 删除 / 重命名、未知依赖 / 失效地图、任务范围与共享树范围、失败停止、每个测试只执行一次、独立手机 gate 不缩水。先跑工具专项，再做一次完整日常校准；后续只有新改动或失败才重复必要层级。

审计背景：[选组与重复执行审计](test-selection-audit-20261020.md)。实施证据：[2026-10-20 实施与验证](test-selection-implementation-20261020.md)。

## CI gates（GitHub #9，2026-10-20）

| Gate | 环境与执行 | 证据边界 |
| --- | --- | --- |
| File safety | Linux / macOS，Node 22.22.2，本机编译 dirfd addon；全部 safety 与文件工具回归；macOS 那一半是 macOS Swift job 里的一步（2026-12-25） | 两个平台的真实临时文件系统；不安装产品 |
| Linux Node / HTTP / Browser | 新 checkout；Node、Python、Ruby、FFmpeg/ffprobe、ripgrep、CJK 字体、UTF-8；固定 Playwright 版本的 Chromium；带校验的内置 embedding 模型；计划选中的 JS，公共/未知边界执行全部；选中的浏览器和真实服务测试达到 9 个时分到 3 台机器，JS 以外的检查只在第 1 台跑 | 模型/外网多数使用夹具；内置 embedding 是实际本地推理；不依赖开发机 Chrome 路径 |
| macOS Swift | 计划选中的 Swift 套件（公共/未知边界全部）、共用渲染、相关 JavaScriptCore Replay、unsigned iOS Simulator App 编译、native shell shutdown | 编译及本机夹具，不等于 iPhone 设备/账号验收 |
| Android | 两个 job 同时跑：Core 源码与 bundle、JVM、Lint、Debug/R8；Android 16 Emulator 上标了 `@CoreFlow` 的 13 条核心流程。全部模拟器测试每晚跑一次（UTC 15:20），也可手动选 `full` | 与共享 Core 变更联动；失败的测试名和错误写在日志与运行摘要里；不等于 Fold6 真机通过 |
| iPhone UI flow | `ios/`（不含 `ios/Tests/` 和 Markdown）、`desktop-ui/opening/` 或该工作流本身有改动时，在模拟器里跑一条从保存连接到聊天的流程，模型是本机夹具 | 其余 UI 测试仍要在 Mac 上手动跑；不等于实体 iPhone 或真实模型通过 |

端到端测试用 `src/testSupport/e2e/journey.js`：真实服务、本机假模型，需要时加真实浏览器页面。页面报错、意外的模型请求和服务崩溃都算失败，证据存在 `.tmp/e2e/`。同一个文件里的流程共用一份时限，到 100 秒会自行收尾并报失败；启动服务的测试要在自己的源码里写出 `src/server.js`，选组靠它识别。现有流程和写法见[端到端测试整理](e2e-journeys-20261222.md)。

主线定义在 `.github/workflows/verification.yml`、`.github/workflows/file-safety.yml`；Android 定义在 `.github/workflows/android.yml`，iPhone 流程定义在 `.github/workflows/ios-ui.yml`。环境准备与 preflight 单列：缺依赖先修环境，产品断言失败保留红色；不增加 continue-on-error、不对失败测试静默重试。macOS job 先跑几十秒的原生壳测试和文件安全，再跑 Swift；前面失败也继续跑后面的，等一次 Mac 就能看到全部问题。iPhone 流程只在系统没能按时交出屏幕内容（XCTest 的 `Timed out while evaluating UI query`）时，抹掉模拟器再跑一次，并留下警告和两次的证据，其他失败直接红。所有 job 输出日志保留 7 天，iPhone 流程只在失败、取消或重跑时上传证据。失败的测试名写在 job 日志末尾和运行页面上。平台专用测试只在对应系统运行，Linux 不执行的原生 Swift 壳测试在 macOS 明确运行。`desktop-ui/localSettings.launchAtLogin.test.js` 与 `scripts/desktop-install-paths.test.js` 里有只在 macOS 执行的用例，CI 目前会跳过，改到对应源码时由 Mac 本机的快速档覆盖。

跨平台 UI 夹具需要中文字体与 UTF-8 locale；流式补充回归由受控事件释放模型响应，不假定浏览器能在固定 4 秒内完成动作。工作流不运行 `test:full`，不打包安装桌面/iPhone 应用，也不访问用户账号与数据。

### CI 先计划、后准备环境（2026-10-21）

iPhone 流程按改动路径触发，其余三个工作流先用 Node 运行 `scripts/ci-test-plan.js`，复用本地选择器。push 比较 `before..HEAD`，PR 使用目标基准的 merge-base，重命名两端均计入；缺基准、历史不全和手动运行保守扩大。纯文档只查链接，不安装 npm、浏览器、Java 或启动 macOS / Android 重型任务。工作流本身仍产生状态，保留原 required job 名称，只有 Linux job 带上第几台（如 `(1/3)`）；计划失败会使对应 gate 失败。

局部 UI 保留整个功能 UI 测试组，再通过真实依赖补选后端测试（包括文件安全）；后端仍保留整功能组。Swift 按真实编译输入选组，相关时才执行 JavaScriptCore Replay；原生 shell 测试仍在 macOS 执行。共享 / 未知 / 检测基础设施变更保留跨平台全检，File safety 的两个操作系统不去重。Android CI 仍保留 Release/R8 与模拟器。四个工作流均取消同一 PR 的过时运行，Android 的每晚和手动运行除外。master 上每次合并的运行都跑完，不被下一次合并取消，因为下一次只比较它自己的改动。

### 本机验收与自动工作流

按[开发规范第 5 节](../MELO_DEVELOPMENT_STANDARD.md#5-按影响范围验证)，Mac 本地检查通过后即可交付。下文的排队和缓存行为由 GitHub 自动执行。开发者和 Agent 不为补绿手动重排 macOS 或 iPhone 模拟器作业。

### 合并后不重跑相同的代码（2026-12-25）

合并不再等 CI，所以合并时 PR 的检查往往还在跑。PR 的计划 job 会上传一个 artifact，名字是 `tested-<文件树>-<选中内容的摘要>`。master 上的 `Reuse finished pull request checks` 按合并提交的第二个父提交找到 PR 的运行，名字完全一致才算同一份代码、同一批检查。那几个 job 还在跑就等，全部成功才跳过 Linux、Android 或 iPhone 流程；失败、取消、跳过、缺少、查询出错、等满 50 分钟或不是合并提交，都在 master 照常运行。逻辑在 `scripts/ci-test-plan.js` 的 `findTestedRun`，读取的是公开仓库的运行记录，权限仍只有 `contents: read`；仓库改为私有后会查询失败并照常全跑。

macOS Swift job 在 master 不跳过：只有 master 存下的编译缓存能给后面的 PR 用。GitHub 的 Mac 很紧张，所以先等 PR 的 Mac 检查，通过后这一次只为存缓存，连续合并时排队的只留最新一次（被替换的显示为取消）。PR 没通过或没跑成的，每次合并各自跑完，不会被替换。审计和 Linux 文件安全不到一分钟，也不跳过。

Swift 只复用编译缓存和 DerivedData，按操作系统、架构、Xcode、源文件和依赖标识隔离；测试每次真实执行。CI 设 `MELO_SWIFT_COMPILE_JOBS=3`（托管 Mac 只有 3 核，默认算出来是一次一组）；iOS 应用编译成功就保存缓存，测试失败也保存。当前选组对比（相同源码基线，JS 文件数，非耗时承诺）：customize/view.js 103 → 26，chat/controller.js 98 → 40，chat.css 80 → 22。证据见 `.tmp/test-cost-camera-20261021/selection-after.json`；专项和完整校准结果见 [本轮计划与验收](test-cost-camera-plan-20261021.md)。

### 审计基线（2026-10-26）

每批运行 `node scripts/audit-inventory.mjs --baseline docs/audit/inventory-2026-10-26.json`，复核增量后随修复提交新的 inventory 与台账。CI 独立 audit job 加 `--check` 并把输出写入 `.tmp/ci/audit/`，任何新增命中（含重复行）都失败；它同时比较当前基线和目标分支 / push 前的基线，不能通过同 PR 抬高基线豁免新增。

`docs/audit/inventory-YYYY-MM-DD.json` 与 `diff.json` 只触发脚本测试组，不作为未知产品运行时边界迫使每批全量；其他未知 JSON 仍保守扩大。扫描器 / CI 工作流本身改动仍需完整校准。规则数字减少仅表示扫描项关闭，功能探针与行为回归另外验收。
