# Melo 开发入口

用中文汇报。先用 `git rev-parse --show-toplevel` 确认所在检出。

## 接手

- 修改前通读[开发规范](MELO_DEVELOPMENT_STANDARD.md)。[总览](MELO_OVERVIEW.md)和 [PROGRESS.md](PROGRESS.md) 篇幅很长，只读总览 §1，再按任务检索相关条目，不通读。记录缺失或与源码冲突时，才补读相关聊天。
- 改代码前读[编码前自检](docs/melo-development-checklist.md)，在 [RSI 工作表](docs/melo-rsi-worksheet.md)选择相关失败编号或新增类别。记录基线、共用约束、最终动作和独立反例。禁止用原句或测试样本决定生产行为。改后核对原例、新变体和正常对照，未验项不得关闭。
- 用 `git status --short`、`git diff` 和 `git diff --cached` 区分已有改动。只暂存自己的文件或片段。
- 新功能按规范先给方案和评分。修改前运行 `npm run scope -- <文件…>`。涉及代码时，对照实际入口，按规范 §3 记录执行链路、跨端影响和审计边界。

## 验证与交付

- **本机同步和旧版清理**。Codex、Claude Code 和其他协作者每批收尾都按[开发规范第 9 节](MELO_DEVELOPMENT_STANDARD.md#9-提交推送与安装)核对本机主目录。合并后同步本机 master，安装单独处理。每个平台只留当前安装版和上一套已核验的回退资料，清理更旧副本与闲置缓存，保护真实数据和未交付工作。

- **仅本机测试（用户于 2026-12-27 明确指定）。** 不在 GitHub 上测试。不创建、启用、排队或重跑 Actions 测试工作流，不通过推送触发云端验证，不上传测试回执。详见[开发规范第 5 节](MELO_DEVELOPMENT_STANDARD.md#5-按影响范围验证)。

- 只测改动影响到的部分。一处改动完成后运行一次 `npm test -- --files <本任务全部改动文件…>`，它会选出相关测试并说明原因。失败时先用 `node scripts/run-focused-tests.js <失败的测试文件…>` 复测，修好后再跑一次原命令。计划显示已扩大到全部时，本地只跑 `node scripts/check-quick.js` 和直接相关的测试文件。
- 本机按影响范围验收，无法执行的项目列为未验。一批集成只在本机执行一次，普通变更按上一条选测。直推或用户要求 `git pp` 时，用 `npm test -- --base <起点提交>`，`git pp` 使用上游提交。除发布验证和用户要求外，不运行无参数的 `npm test`、`--all`、`--full` 和 `npm run test:full`。
- 测试结果只看终端摘要、`summary.json` 和失败行，不读完整日志。
- 每批合并前按规范 §6 更新一次总览和 [PROGRESS.md](PROGRESS.md)，运行 `npm run progress:codex`。写清实际验证结果、证据和未验项。提交时署名实际使用的 AI。
- 保护账号和原数据。`git pp`、推送、覆盖安装各需用户明确授权。按规范 §9 核对安装设备、版本与备份，已明确的授权无需重复询问。
