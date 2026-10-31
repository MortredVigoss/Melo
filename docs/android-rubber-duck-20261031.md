# Android Rubber Duck 0.10.13

状态：2026-10-31开始，2026-11-01实现/验证并安装完成；基于fd198a6。用户明确选择参考图里的可爱Rubber Duck并要求会动，沿用现有皮肤入口/播放器/语音交互，新增第三款“小黄鸭”；原语音及播放Loop修复不重写。仅本地实现/提交，不发布或上传私人Trace。

## 实现和验收范围

- imagegen内置工具生成同一角色的九宫格透明关键姿势，原图按参考风格而非连UI复制。源图和八段基础VP9+alpha动画约2MB，公开项目资产随Git提供；旧私有包仍保留原Release hash，不需要发布新包。素材/完整Prompt和重建说明见[素材说明](../assets/pets/rubber-duck/README.md)。
- 通用可选skin.animations覆盖，不把八个动作冒充成106个独立动画。Native scheduler保持同一单调Token与活动工作状态，换皮肤或从静态图恢复后不误处理旧视频ended，不重置听写或另建ChatEngine。
- idle轻晃/眨眼、listen歪头、think上望、speak动嘴、done小跳、fail低头、drag摇摆、click回应。第一版是3D风格帧动画，不是实时3D模型，不包含音效；默认旧设置保留，用户可从系统→桌宠选择。

## 验证进度

Catalog全部220文件hash一致；Helper10/10及JVM219/219通过，Debug/AndroidTest构建通过；浏览器逐段真实WebM解码8/8，480×270、24fps、1.25–4秒，透明角alpha=0、躯干alpha≥250、各段不同帧有显著像素变化。初始要求躯干alpha必须精确255导致254失败，调整为有损编码的不透明容差；没有放宽透明角或运动检查。
Emulator桌宠组合13/13通过（含两项鸭子动作/重启、录音中换鱼→静态图→鸭子仍一条消息）；截图首次在decoded回调同刻取图未看到已合成帧，追加实际屏幕黄色像素等待后两项鸭子原生测试再次2/2通过，保存实际可见截图并人工核对；重复的两项不重复计入13个唯一测试。没有把decoded回调或布尔状态单独当最终可见证明。

重建首轮缺少playwright包名（本库已有playwright-core）及Linux FFmpeg且sudo需密码；已使用现有Windows FFmpeg并支持WSL路径转换，无需sudo或新增API。失败/改正日志均留.tmp/rubber-duck-20261031。

## 最终Scope与交付

- 完整任务文件同范围test:plan/npm test run-jJU6Il：语法/文档/生成器/Renderer预检通过；Android JVM/Lint/Debug/Release/R8全部通过（318.11秒）。JS4651通过/2失败/15跳过，仅既有winter-pack两项缺少桌面私有原素材；没有超时隔离复测，不称全仓GREEN。前轮Desktop Sync SQLite失败这轮未复现，但本次不同源码的必要整批验收不等于已修复其原因，旧失败仍留档。
- 因JS在既有失败处停止，独立执行计划内设置Browser通过（errors=[]）；Swift Linux明确跳过，不称macOS/JavaScriptCore或桌面新皮肤验收。本轮没有改Agent Loop、ASR提供方或私有Trace外发规则。
- Fold6保留数据覆盖安装0.10.13（37），主APK SHA256为5955d1636ba0ba21b7b5c326457b3bf9157698dd28a2d48127b4f4856a923ca3，安装后base.apk SHA相同；签名沿用原da629e0685cca1745c5ffe6aa80cbc8c07f1e7b5cbe4fc5a82644fc72721d212，未卸载/清数据。
- 本机备份后通过原UI进入桌宠设置、选择“小黄鸭”。实机展开屏1856×2160显示Duck并实际截图核对，无渲染错误；未冒充新皮肤折叠实测或人声ASR测试。原41对话/144消息、Settings/Runs/Scripts/Agent/Project/Knowledge保持；四份其他SharedPreferences（含凭证密文）逐字节保持，Pet偏好仅skin从fish改duck，原140dp大小、语音/位置/自定义设置不变。
- Pet FGS=true、Accessibility Bound=true，使用既有task ID回到原页面且核对同一个Activity；未发真实模型请求、未实机录音、未改亮屏/权限。私人备份/手机截图只留Windows work/rubber-duck-20261031，不进Git或发布。
- Windows artifacts已导出Melo-0.10.13-debug.apk、SHA文件、rubber-duck-preview.gif、生成素材/Prompt说明。源图和八段公开clips进入本地源码提交；未推送/运行git pp/发布Release。公开GIF由实际idle WebM转出，包含轻晃与眨眼，其他交互状态由同一播放器切换。

收尾仅更新三份状态文档；一轮误带未再修改的素材README触发了额外全量，run-pEh7Od在JS阶段主动终止，未当作通过或产品失败重试。改按真实变动的三份文档完成run-rTxmPE检查；完整运行时范围的主验收始终为run-jJU6Il。
