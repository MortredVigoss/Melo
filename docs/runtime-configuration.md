# 本机运行配置

「定制 → 高级 → 运行行为」支持编辑、保存或取消，保存到当前 MELO_HOME 的 config.json。环境变量显式覆盖，界面显示来源并锁定控件。取消不写磁盘，保存失败保留草稿。账号密钥和 Agent 权限不属于这些开关。

| config.behavior 字段 | 环境覆盖 | 默认 | 范围 |
| --- | --- | --- | --- |
| browserControl | MELO_CDP_ENABLED | false | 提供浏览器操作工具，仍须 Agent 授权 |
| toolChainHistory | MELO_TOOL_CHAIN_HISTORY | false | 工具调用历史进入后续上下文 |
| turnContextInSystem | MELO_TURN_CONTEXT_IN_SYSTEM | false | 本轮上下文放入系统提示 |
| offlineMemory | MELO_OFFLINE_ONLY | false | 记忆提取、压缩、向量只使用本机服务；不改变聊天连接 |
| mediaExtraction | MELO_DISABLE_MEDIA（反向） | true | 提取附件内容 |
| externalWebReaders | MELO_DISABLE_EXTERNAL_WEB_READERS（反向） | true | 允许已配置的外部网页读取服务 |
| commandSandbox | MELO_DISABLE_COMMAND_SANDBOX（反向） | true | 在系统沙箱里运行命令，规则见下文 |
| toolTrace | MELO_TOOL_TRACE_ALWAYS | false | 显示成功工具记录 |

覆盖接受 true/false、1/0，不区分大小写；空或无效值使用保存值。不会改写 process.env。每次操作在入口捕获环境与当前 home。旧 toolChainHistory=true 在没有新版值时保留。
工具协议使用 config.toolCalling：auto/native/legacy；MELO_FUNCTION_CALLING 支持这些名称或布尔别名。目录显式 tools=false 时不发送原生工具。MELO_CHAT_TOOLS 是旧 opt-in，不能推翻显式 legacy。两种协议都经过能力与用户限制检查。

## 子进程能读到的环境变量

Melo 启动的进程不会拿到 Melo 的全部环境变量。规则在 `src/runtime/childEnvironment.js`，启动进程统一用 `src/runtime/childProcess.js`。

| 谁 | 得到什么 | 怎么放行 |
| --- | --- | --- |
| 命令和辅助程序 | 除密钥以外的全部变量 | 「高级 → 运行行为」填变量名，存为 `config.childEnvironmentAllow`，下一次启动进程时生效 |
| 外部工具服务（`mcpServers`） | 基本变量（用户目录、PATH、语言、代理、证书、npm 设置等）和该服务 `env` 里写的值 | 在该服务的 `inheritEnv` 里列出变量名，然后重新连接 |

名字里有 key、token、secret、password 等词，或值是带密码的地址，就当作密钥。代理变量例外，会原样传下去，所以代理地址里的密码子进程能看到。被拦下的变量只在提示里写名字，不写值。

这只管环境变量。命令能读写哪些文件由系统沙箱决定。

## 命令的系统沙箱

规则在 `src/safety/commandSandbox.js`，对话、成员和无人在场的任务都经过 `src/tools/builtins/bashTool.js`。审批队列里的固定项目命令（`workspaceMutations.js`）也在沙箱里运行，被拦下时只说明原因，不能放行。

| 位置 | 命令能做什么 |
| --- | --- |
| 工作文件夹、临时目录、常用工具的缓存 | 读写 |
| 存放密钥和登录信息的位置、整个 MELO_HOME | 不能读写。例外：本对话的工作文件夹可读写，技能、附件和媒体缓存可读 |
| 其他位置 | 只读 |

macOS 用系统自带的 `sandbox-exec`，并禁止命令打开或控制其他应用、经 `launchctl` 或 Docker 在沙箱外启动程序。Linux 用 `bwrap`（软件包 bubblewrap）。第一次用到时实际试跑一次；没有可用的沙箱时，命令照旧运行，命令卡片和「运行行为」里写明沙箱未启用。

命令失败，并且报错对得上沙箱的规则时，出现第二张卡片，列出被拦下的位置。允许后命令在沙箱外从头再运行一次。这个许可只管一次，没有“这次任务都允许”和“始终允许”。命令明知要出沙箱时可以直接申请，只出现一张卡片。没有用户在场时一律停下等用户。

关闭：「定制 → 高级 → 运行行为」取消勾选“在系统沙箱里运行命令”，从下一条命令生效；或用 `MELO_DISABLE_COMMAND_SANDBOX=1` 启动。

不在范围内：网络访问，工作文件夹里自己放的密钥，外部工具服务（MCP），以及自带容器的开发任务。

## 服务、预算与安装

- 本机模型服务只使用模型设置里保存的连接（地址是本机的连接）；离线压缩不再探测 Ollama / LM Studio / llama.cpp 的默认端口。默认地址集中于 src/shared/localServices.js；自定义声音为 customVoiceBaseUrl，界面依据服务身份/地址，不猜端口。记忆向量只由随 Melo 分发的模型生成（2026-11-14 删除了 Ollama / OpenAI / 自定义 HTTP 向量适配器和 MELO_OLLAMA_URL、MELO_EMBED_HTTP_URL）；MELO_EMBED_PROVIDER 只用于选择代码里注册的提供方（测试用）。
- 搜索数量、正文预算、超时、缓存时限使用 operationalLimits.search 及现有搜索设置。共享循环、委派、工具保护在 shared/protocol/agent-loop.json；记忆算法默认值集中于 src/memory/limits.js。实时预算与入口选项优先，安全边界不开放无限执行。
- 后台 scheduler 通过构造参数注入间隔；纯算法、绘图坐标、协议容量不全部塞进设置页。Telegram 已归档，不重新开放其轮询设置。
- 桌面安装默认 ~/Applications/Melo.app，快捷入口为产品仓库父目录；MELO_DESKTOP_INSTALL_DIR、MELO_DESKTOP_SHORTCUT_DIR 可指定绝对目录。拒绝覆盖非 Melo 应用和源构建目录，保留账号数据。
- 桌宠源默认仓库内 desktop-pet，MELO_PET_SOURCE 可覆盖；不再引用开发者个人目录。

素材导入使用 `MELO_PET_SOURCE_DIR` 或 `--from`，没有隐式源目录；这与桌宠代码打包的 `MELO_PET_SOURCE` 分开。

全部行为、诊断和兼容开关见[环境开关目录](env-flags.md)。

## 开发诊断

| 变量 | 用途 |
| --- | --- |
| MELO_TEST_MODE | 隔离测试，不能用于正常用户启动 |
| MELO_DEBUG | 逗号分隔 scope 或 * |
| MELO_PROMPT_DEBUG / MELO_VERIFY_DEBUG | 提示与核验诊断 |
| MELO_DEBUG_VISION / MELO_GRAPH_DEBUG | 图片输入与执行图 |
| MELO_SEARCH_TRAIL_LOG / MELO_PERF_LOG | 检索证据轨迹与性能 |
| MELO_TG_DEBUG / MELO_DC_DEBUG / MELO_DC_VOICE_DEBUG | 渠道诊断；Telegram 仍归档 |
| MELO_DEBUG_MEMORY | 记忆诊断 |

旧诊断入口仍用 1 启用，默认关闭，不放入用户设置页。日志可能含任务内容，调试后关闭。MELO_CLASSIFIER_MODEL 随旧 extraFast 下线，无生产消费者，不作为可用配置。
