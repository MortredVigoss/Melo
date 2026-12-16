# Melo 开发入口

用中文汇报。先用 `git rev-parse --show-toplevel` 确认所在检出。

## 接手

- 修改前通读[开发规范](MELO_DEVELOPMENT_STANDARD.md)。从[总览](MELO_OVERVIEW.md) §1 开始，按任务查功能索引和最新交接。记录缺失或与源码冲突时，才补读相关聊天。
- 用 `git status --short`、`git diff` 和 `git diff --cached` 区分已有改动。只暂存自己的文件或片段。
- 新功能按规范先给方案和评分。修改前运行 `npm run scope -- <文件…>`。涉及代码时，对照实际入口，按规范 §3 记录执行链路、跨端影响和审计边界。

## 验证与交付

- 先跑 `npm run test:plan -- --files <文件…>`，再用同一份完整清单跑 `npm test -- --files <文件…>`。合并或推送前按[检测规则](docs/testing-workflow.md)运行 `npm test -- --base <本批起点提交>`。
- 按规范 §6 更新总览和 [PROGRESS.md](PROGRESS.md)，运行 `npm run progress:codex`。写清实际验证结果、证据和未验项。提交时署名实际使用的 AI。
- 保护账号和原数据。`git pp`、推送、覆盖安装各需用户明确授权。按规范 §9 核对安装设备、版本与备份，已明确的授权无需重复询问。
