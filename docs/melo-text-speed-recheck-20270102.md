# 旧文字提速仓库删除前复核 · 2027 年 1 月 2 日

**结论为保留。** 对照开始和结束时，GitHub 与本机 master 均为 [2ce391b7](https://github.com/MortredVigoss/Melo/commit/2ce391b74d5da8158b81f7c73489b0c793ddc260)。旧仓库仍有可复现的有效行为未进入当前主线。保留原仓库、关联检出和未提交内容。此次只核对并补充交接，没有修订产品代码、推送或重新安装。

## 比对范围

共同起点 704d01f3。旧文字提速分支至 6df97e8c 共 14 个提交，305 个提交差异文件和 58 项未提交变化合成 311 个净差异文件，含 182 个实现或配置文件、101 个测试、20 份文档、8 个生成物。逐路径比对 Git 对象与文件模式，并检查另外两个关联检出。早期 latency 检出另有 14 项本地变化，policy 检出无改动。旧仓库的净差异自上次审计后未变。

[前次整合](melo-history-audit-20270101.md)确实移入了桌面修订稿、部分移动端预览、协议校验和文件恢复机制。本次发现，同类功能在普通文字、工具调用和图像生成等分支仍有差别。以下列出已复现的差异。未逐个证明其他文件行为等价。

## 复现结果

| 主线入口 | 同一输入下的对照 | 旧实现的来源 |
|---|---|---|
| [Android 普通文字](../android/app/src/main/java/com/melo/android/chat/SharedChatAgent.kt) 889–899 行 → [ModelClient](../android/app/src/main/java/com/melo/android/network/ModelClient.kt) 95–112、219 行 | 无工具、无原生搜索时会走此路径。收到完整正文、停止原因和 `[DONE]` 后，旧版不再读取，主线仍多读一次。模拟提供商不关闭连接且下次读取报错，主线丢失本次正常返回。正常 EOF 对照两端均通过。 | ad79b1c 的 readReplyEvents 及后续修订 |
| 同一 Android 路径 | 已缓冲的 96 段正文、结束帧和结束标记，最终正文相同。旧版触发 2 次文字回调，主线 98 次。回调数不等于界面实际绘制次数或真实耗时。 | 旧版 ReplyDraft 和读取前刷新 |
| [iPhone 接口读取](../ios/Melo/Network.swift) 140–171 行 → [ModelStream](../ios/Melo/ModelStream.swift) 81–83、192–194 行 | 用 URLProtocol 分别送出 Chat Completions 的 `[DONE]` 和 Anthropic 的 `message_stop`，含用量。正常关闭响应时两版都返回正确正文和用量。终态后保留连接再模拟超时，旧版两项成功，主线两项均返回 -1001。解码器已识别结束，外层读取仍在等待。 | 0f34e64 的 decoder.closed 处理 |
| [桌面图片工具](../src/tools/builtins/imageTool.js) 410–412、464–466 行 → [MiniMax 保存](../src/images/imageGen.js) 149–200 行与 [Codex 保存](../src/images/codexImageEngine.js) 450–495 行 | 合法 PNG 两边均原样写入。保留文件头但内容损坏、尾部截断这两种变体，当前两个保存入口合计 4 次均报告成功并写入损坏数据，旧版均拒绝且未生成目标文件。范围限定为这两个工具保存入口。 | 40dea5c 的 decodedImageMime 与后续发布逻辑 |
| 同一 MiniMax 入口 | 模拟接口分别返回带错误、声明取消、单图请求却返回两个地址的回执，每次仍提供可读图片。旧版 3 次均零下载，主线均继续下载并落盘。Codex 同条件两版都能拒绝。 | 6df97e8c 之后尚未提交的 imageGen.js 校验及测试 |

## 验证边界与复查方法

* 用原仓库图片校验和流停顿测试对照两套实现，只调整临时测试的模块导入位置。旧版 24/24，主线 22/24。另各自选跑桌面模型适配器的 8 项文字流测试，均通过。
* Android 用两套真实 ModelClient 与同一 OkHttp 内存响应源执行 `testDebugUnitTest --tests com.melo.android.HistoryReplayTest`。旧版 3/3，主线 1/3。Swift 按各自的 ModelStreamTests 源文件清单编译，注入同一 URLProtocol。旧版 4/4，主线 2/4。
* 另用相同的 12 组图像模拟结果核对下载次数、方法返回和临时目标文件的实际字节。全部测试使用隔离样本。未向真实供应商发请求，未用真实聊天或密钥，不代表真机网络实测。部分用例覆盖同一问题，不能按测试失败项数相加推算缺陷数。
* 本机材料位于产品根目录 `.tmp/history-20270101/text-recheck-20270102/`。inventory.json 是逐文件清单，HistoryReplayTest.kt、Replay.swift、images.mjs 为复现输入，result-*.xml、ios-*.txt、image-*.json 为结果。编译副本和临时缓存已回收。

## 删除前的判据

先把移动端的结束信号、用量尾帧与文字刷新行为接入现版实际调用路径，在图像工具写盘前核对单次请求的回执与可解码内容。用上述正常、异常和延迟关闭三组输入复测。删除前还须重新检查其余独立改动、关联检出与使用状态。保留主线当前的授权、调用预算和结构化意图处理。
