# Fold6 安装 0.10.8 本地诊断修补版（2026-10-30）

用户明确要求安装。实际安装包是 `62df206` 的运行时修补构建，当前 HEAD `93cd057` 后续仅文档变化；未修改发布 Tag，不是重新下载旧公开附件。没有为安装改 Loop、改模型连接或执行用户任务。

- 版本：0.10.8 / versionCode 32 / targetSdk 36。
- APK SHA256：`23a6c0aeb4bf398a31251eb6ffacab1918b0c0733d8fb5424ff034c3afa6111e`，224648707 bytes。与旧公开 0.10.8 的哈希不同，包含后续本地诊断修补。
- 签名 SHA256：`da629e0685cca1745c5ffe6aa80cbc8c07f1e7b5cbe4fc5a82644fc72721d212`，验证通过。APK 已复制到 Windows 任务目录 artifacts 下的 `Melo-0.10.8-local-diagnostics-debug.apk`。
- 经 Android Phone Control Skill 的既有 ADB 5038 发现并连接 Fold6；只使用已授权设备，没有重启其他 ADB Server。
- 安装前停止 Melo，并只在本机 work/ 保存 databases / shared_prefs 的私有备份；SQLite quick_check 正常。不上传备份、Trace 或凭证。
- `adb install -r` 返回 Success；未卸载或清除数据。安装后的 base.apk 在手机上计算 SHA256，与待安装 APK 完全一致。
- Activity 冷启动 Status ok，TotalTime 1538 ms；安装后进程存在。不把此回执称为完整手机任务成功。
- 安装后逐一核对：原 38 个 Chat ID、126 个 Message ID 全部存在；active Connection 未改变，仍是 Bedrock `us.anthropic.claude-opus-5-5`。
- `melo.credentials.xml` 与备份逐字节相同；未读取或打印明文 Key。Android / WebView 自身的运行计数 Prefs 会更新，不作为凭证丢失处理。
- 最后读取 UI 时前台已是 Google Maps，未继续接管屏幕或发送测试任务；未调用模型 API。

本次直接使用已验证且运行时未变的 APK；没有重复整套产品测试。原构建的 JVM205、Native8 与快速档验收边界见[诊断专项](android-model-followup-debug-20261028.md)。本次新增证据只覆盖签名、安装包身份、安装/启动与数据保留，不证明旧 Modal HTTP400 的根因已修复。文档单独执行同范围 Gate，不推送或发布。
