# Android 后台操作：Shizuku 接入

用户 2026-11-15 恢复后台操作，选定先用 Shizuku。沿用分支 `claude/voice-bridge-20261108`，不推送、不自动安装。任务结束不回 Melo。

## 方案与范围

- Shizuku：本次选定。手机已有该 App；使用 MIT 的 API/provider 库。先做一个任务、一块屏，不实现多屏并行。
- 自连 ADB：另需配对、密钥和连接管理，本次不做。
- Termux：可做文件处理，但不能代替后台屏的系统权限通道，本次不做。

参照 dsh-Go 的机制，独立重写；不复制其 AGPL 或 Phase 派生源码。第一阶段只提供用户手动授权及本地通道/建屏自检，不向模型声明后台操作可用。

## 执行链路与审计边界（修改前）

入口：`DeviceAgentScreen` 的用户按钮 → `BackgroundAccess` 检查 Shizuku 是否运行/授权 → bind UserService → Binder 的 probe/self_check → `BackgroundService` 检查调用者 UID → DisplayManager 创建 VirtualDisplay → 读取实际 displayId → finally 释放 VirtualDisplay 和 ImageReader → 回执显示在同一页面。

共享状态：BackgroundAccess 的 Binder、ServiceConnection、连接结果；Shizuku 的用户授权由其自身管理。第一阶段不写 Melo 用户数据库、文件、模型历史和配置，不改变 foreground DeviceExecutor。断线清空连接状态；取消等待时 unbind；自检拒绝锁屏；异常返回稳定 code，不显示含私人内容的 exception message。

覆盖：Android Manifest/provider、依赖、R8 入口、权限按钮、Binder 协议、调用者身份、UID、连接/断开、建屏与 finally 清理。

停止：到 Android 系统服务和 Shizuku API 边界；不修改 Shizuku。JVM 只能验证纯策略，真实 Binder/建屏需要获得授权的设备。iPhone/desktop/shared core 未改。第一阶段不启动其他 App、不输入、不执行任意命令、不访问 Download。

## 阶段

1. 通道和建屏自检：代码完成，构建通过；真实通道和建屏尚未验证。
2.后台 App 打开、截图、树读取、输入及主屏不变验证：未开始。
3. 接入 phone_open(background=true)、独立屏幕身份、任务取消与清理：未开始。
4. 独立 android_shell，每条命令原生确认，超时/取消结束进程组：未开始。

## 验证边界

Shizuku 已安装不代表服务运行，也不代表 Melo 已获授权。用户必须自己启动和授权。任何阶段只有构建通过，不可宣称后台屏可用；Fold6 Android 17 的隐藏接口需要真机结果。失败不改用前台、不换通道、不重放已发动作。

本阶段证据：`~/.cache/melo-rebase/shizuku-jvm.log`（JVM），`shizuku-check.log`（JVM/Lint/Debug/Release），`shizuku-instrumentation-build.log`（Android 测试编译）；快速档 `.tmp/test-runs/run-4EWWLD/summary.json` 通过，Linux 自动门禁未执行的 Android 阶段已单独执行。`BackgroundBinderFlowTest` 只编译、未在设备运行。没有安装手机，没有请求模型。
