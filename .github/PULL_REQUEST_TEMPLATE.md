## 改了什么

<!-- 简要说明本 PR 的改动内容。 -->

## 为什么

<!-- 关联的 Issue、要解决的问题或需求背景。Closes #<编号> -->

## 如何验证

- [ ] 在 `dsh-session-progress/` 下运行 `npm test` 全部通过
- [ ] `node --check client.js && node --check index.js && node --check shared/activity.js` 通过
- [ ] 在 DSH 中实际刷新/重启并确认界面可点到（若涉及界面改动）

<!-- 测试命令输出或界面截图。 -->

## 检查清单

- [ ] 只使用真实会话事件，不伪造进度、阶段或 ETA
- [ ] 未新增对外网络请求或上传会话内容
- [ ] 新增 CSS 类与变量使用 `pd-` / `--pd-` 前缀；对宿主的接管可逆
- [ ] 行为变更附带会在实现缺失时失败的测试
- [ ] 已同步更新受影响的 README / DESIGN / CHANGELOG
- [ ] 我同意以本仓库的 MITNC-1.0（MIT + NO CLAUDE License）授权本次贡献
