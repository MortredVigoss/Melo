# 方案 B 的开发工具与观察链路

2026-11-28，起点 master ea118fb2。用户选定 B，要求优先打通文件、iPhone 模拟器和进度观察，本轮暂缓运行测试。

## 改动前的核对范围

- 桌面面板 handleDevelopment、developmentRoutes 和 development_job → developmentRuntime.prepare → service.start → implement/review → candidateTools → 受限 Docker、私有 Git、独立验证副本。原来的根目录读递归扫描 5,000 项后失败；写入要带旧哈希；只读审查必须读到证据和实际改动文件。原文件操作没有分段、目录分页、定点替换。
- createJobStore 的作业锁、job.json、runs 中的命令日志 → details、developmentCheckpoint → Mac 和手机同步。审查/实施执行都借助 runSubAgent。已有阶段持久化，尚缺文件级活动、当前设备观察、预算和跨次尝试诊断。
- ios/scripts 的验证脚本已使用 simctl、xcodebuild 和 XCTest。桌面产品入口此前未接入这些能力。此机 Xcode 提供 simctl、devicectl 与 DeviceHub.app。simctl 的 io 负责截图，任意控件操作需要另一条 UI 自动化通道。观察用户的原手机或桌面不能充当隔离沙箱。
- 跟踪至 Git 树、容器回执、Apple 工具的进程退出与结构化结果、任务检查点。模型提供商、Docker、CoreSimulator 和设备系统内部属于外部边界；本次静态审阅不能证明模型收益、触控有效或真机发布成功。

## 本次实现与使用入口

本地分支 `codex/rsi-tools-20261128`，开发副本为 `/Users/mortred/Desktop/melo/worktrees/rsi-tools-20261128`。从该版 Melo 的「工具与任务 → 隔离开发」进入。开发容器只取提交过的源码。做自开发时，仓库根目录可以选择上述副本。模拟器可单独用于普通开发作业。

| 所需能力 | 接入情况 | 证据与限制 |
| --- | --- | --- |
| 看代码与定位文件 | 实施与审查均可逐级列目录、按文件名递归搜索、按行或字符分页读取。内容检索和 Git 历史可由实施者在容器里运行 grep、git 等命令 | `candidateFiles.js:candidateFileOperation`、`agent.js:candidateTools`。跳过管理目录和符号链接，读回整文件哈希 |
| 新建、修改、删除 | 修改使用整文件哈希，支持唯一文本块替换、受控删除、创建父目录，替换文件保留执行权限 | 只操作候选树。审查 Agent 只能读，直接分发时也没有写工具 |
| 编译、命令、验证 | Linux 在指定不可变 Docker 镜像内执行。B 作业检查依赖锁标记。起始版本先运行固定检查，每次候选再验证，持久化退出码、日志及源码树 | Docker 不挂载宿主仓库或凭据。开发命令、模型自述都不能充当独立验收 |
| 两代开发 | 创建时可载入文件工具示例，或填写下一项任务与独立 Node 验收脚本。候选通过审查后自动做配对。旧版与新版的文件工具从各自 Git 提交取出，在容器中实际执行，同一份源码分别由二者处理 | `iteration.js:isolatedFileDriver`、`service.js:scheduleComparison`。目前可演化的是文件工具实现。模型连接、命令权限和控制器在宿主固定。库存示例是公开题，私人验收脚本由用户另外给出 |
| 预算、停止、回执 | 默认两代，起始代最多三次尝试，总计 20 万 token 和 90 分钟。两位开发者平分对照份额。可选 1–3 组，各组交换运行顺序。独立验收、只读审查与敏感差异人工确认后才计入成绩 | 单组显示样本不足。三组均通过且预选指标中位数改善至少 20% 才登记此次任务有收益。中断保留已预扣额度。相同修复失败两次停止 |
| 本机参考应用 | 选择本机 iPhone Simulator 的 .app，在作业私有区域冻结一份，在独立空模拟器里启动、读取控件、按标识点击、输入、滑动、截图、验证控件 | 模型连接已登记视觉能力且协议支持图像时，截图经已有缩图与原生工具回传通道送入下一轮。文本模型使用控件树。默认查找当前源码树的 `ios/build-preview/Products/Debug-iphonesimulator/Melo.app`，也可指定完整路径或 `MELO_DEVELOPMENT_REFERENCE_APP`。此目标的观察不能证明新候选已通过 |
| 构建和检查 iOS 候选 | 可配置一台独立 Mac / macOS VM。宿主导出候选 Git 树中的 ios 子树，远端编译模拟器应用。验收可指定首屏控件，控制器在全新设备重新安装、启动、等待控件、保存截图并绑定提交与构建输入摘要 | `simulator.js:invoke`、`simulator-worker.py:perform`。在隔离机上运行 Xcode 构建阶段，宿主只收回报告与图片。该路径使用提交内的 Xcode 工程、Swift 和已生成资源。共享源变化时开发作业需先重新生成资源 |
| 设备窗口与真实手机 | 桌面可打开当前 Xcode 的 Device Hub（旧版支持 Simulator 窗口）。开发工具检查返回 Xcode 已知/已连接的 iPhone 数量，任务脚本只能选择作业所属的模拟设备 | 打开设备窗口和截屏各有独立回执。真机解锁、开发者信任和钥匙串批准仍由系统处理 |
| 自动监测 | 记录当前工具、相对路径、状态、原生构建阶段、活跃命令与最近 80 个事件。Mac 面板自动刷新，手机读取同一开发作业检查点。业务控制器负责核对命令结果和指定控件 | `development_job` 提供 `progress` 和 `capabilities`。文件内容、输入文字和截图字节不进入手机检查点。人工开启的模拟器在闲置后清理，作业退出及中断恢复时核对清理 |
| 合并、生产覆盖与回退 | 现有开发作业导出版本绑定候选包。仓库已有独立正式发布脚本。当前分支没有让 Agent 跳过批准或直接覆盖日常设备的入口 | 生产更新仍缺完整运行版本固定、独立发布助手、原数据对账及失败恢复实演。设备侧模拟器证据不能替代上述门槛 |

### 环境与原生构建配置

本次只登记了本机工具与运行时。Xcode 有 iOS 26.4 和 27.0 及 Device Hub。原 Docker 镜像无锁文件标签，已用仓库脚本重建 `melo-development:local`，镜像 ID 前缀 `58fa970f8f9c`，与当前依赖锁摘要 `933dea93…` 相符。构建日志在本机 `/tmp/melo-rsi-development-image-20261128.log`。Homebrew 安装 AXe 因系统 CLT 版本未完成。改用上游 v2.2.0 同一份发行包，核对 SHA-256，按上游配方签名到当前用户的 `~/Library/Application Support/Melo/DevelopmentTools/AXe-v2.2.0`，已读取 CLI 参数说明。其他 Mac 可运行 `sh scripts/install-development-axe.sh`。[AXe 项目与命令说明](https://github.com/cameroncooke/AXe)

候选构建机需要 Xcode、iOS Simulator runtime、AXe，以及一个没有个人账号或发布凭据的临时 macOS 环境。运行 Melo 的 Mac 通过已固定主机密钥的 SSH 别名访问它，在服务启动环境中设置 `MELO_DEVELOPMENT_MAC_WORKER` 为该别名。在专用构建用户的主目录建立 `.melo-disposable-worker` 标记；使用隔离网络与专用账号，任务批次结束后恢复干净的 VM 快照。控制器拒绝在当前日常 Mac 的同一个系统启动实例上构建不受信任候选。此处记载首轮实现；后续已按用户选择登记同机 Xcode 沙箱，见[原生发布与恢复](rsi-native-release.md)。

### 本轮检查边界

仅做源码调用链核对、语法解析、依赖与模块索引检查。已补开发文件读写、跨代取版、预算预扣、评估和能力边界回归用例。按用户要求暂不运行这些测试、不启动模拟器、不发起模型请求。没有模拟器触控、两代真实模型成绩、Mac 安装或 iPhone 真机覆盖回执。正式发布仍按[原方案](rsi-plan-20261128.md)的阶段门槛推进。
