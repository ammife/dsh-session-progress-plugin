# 参与贡献

感谢你愿意改进 **DSH 会话进度插件**。提交 Issue 或 Pull Request 前，请先阅读本指南。

## 报告问题

- 使用 [Bug 报告](.github/ISSUE_TEMPLATE/bug_report.md) 模板提交，说明 DSH 版本、操作系统、Node.js 版本、复现步骤、期望结果与实际结果。
- 请附上必要的日志或截图，并**先移除会话标题、提示词、路径中的隐私信息**。
- 安全漏洞不要公开提 Issue，请按 [SECURITY.md](SECURITY.md) 私下报告。

## 开发环境

- Node.js ≥ 22.15（依赖内置 zstd 解压能力）。
- 零运行时第三方依赖；`react` 由 DSH 宿主提供。
- 无构建步骤：`client.js` 为纯 JS，CSS 内嵌在 `var CSS` 模板字符串中；`shared/activity.js` 是零依赖纯函数核心。

```bash
git clone https://github.com/ammife/dsh-session-progress-plugin.git
cd dsh-session-progress-plugin/dsh-session-progress
npm test
node --check client.js && node --check index.js && node --check shared/activity.js
```

本地接入 DSH 的方式见根 [README.md](README.md) 的「安装」一节。

## 代码约定

- **只读、零外联**：插件只读取本机会话日志并提供本地只读 HTTP 路由；不得新增向外部发送会话内容的行为。
- **按轮次作用域**：进度、遥测、健康分只统计当前轮次事件，不把上一轮调用计入本轮。
- **不伪造数据**：没有证据时返回 `null` / 空值或省略，不编造进度、阶段或 ETA。
- **样式隔离**：新增 CSS 类与变量统一使用 `pd-` / `--pd-` 前缀；除对接宿主的接口标识外，不修改宿主节点或 React 树。
- **可逆接管**：对原生任务清单的任何隐藏都必须随进度条卸载、隐藏或偏好关闭立即撤销。
- **零依赖**：新增运行时依赖前请先开 Issue 讨论。
- 保持现有中文注释与文档风格；面向用户的文案使用简体中文。

## 测试要求

- 行为变更必须附带能在实现缺失或回退时失败的测试（`tests/*.test.mjs`，使用 `node:test` 与 `node:assert/strict`）。
- 提交前在 `dsh-session-progress/` 下运行 `npm test`，确保全部通过。
- 新增或修改数据模型、HTTP 路由、偏好键时，同步更新根 `README.md`、`dsh-session-progress/README.md` 与 `DESIGN.md`。

## 提交与 Pull Request

1. 从默认分支拉出独立分支，一个 PR 聚焦一件事。
2. 提交信息使用祈使语气，说明「改了什么、为什么」；关联 Issue 时在描述中注明 `Closes #<编号>`。
3. PR 描述请填写 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)，并确认测试通过、文档已同步。
4. 提交即表示你同意以本仓库的 MITNC-1.0（MIT + NO CLAUDE License）授权你的贡献。

## 行为准则

参与本项目即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
