# 更新日志

本项目的所有重要变更都会记录在此文件中。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.6.5] - 2026-12-27

### 新增

- **全局字体设置**：设置面板新增「全局字体」字号（小 / 标准 / 大）与字重（默认跟随主题 / 常规 400 / 中等 550 / 加粗 700），同时作用于进度条与轮末提示条内的全部文字，包括标题、正文、辅助信息、百分比、按钮、设置项、遥测与健康提示，不再只调整百分比。
- 全局字号沿用宿主 `--dsh-content-font-size` 与显示比例，并对 15 个 `--pd-fs-*` token 整体缩放；全局字重统一覆盖两个根节点内文字层，跟随主题时保留各皮肤原有层级。
- 进度条与轮末提示条通过模块级偏好监听同步字号/字重；v0.6.4 的旧偏好键 `pctSize` / `pctWeight` 读取时作为回退，保存后迁移为 `fontSize` / `fontWeight`。

### 测试

- `tests/dock.test.mjs` 扩至 30 项：新增全插件字号 token 缩放、全局字重覆盖、旧字段迁移、非法值回退、CSS 作用域与进度条/轮末提示条同步测试；合计 78 项通过。

### 文档

- 根 `README.md` 与包 `README.md` 同步主题数、测试数、配置表、兼容范围与全局字体说明；包描述改为反映低亮主题与全局字体设置。

## [0.6.4] - 2026-12-27

### 新增

- 设置面板新增「进度数字」一行：百分比字号可选小 / 标准 / 大（×0.86 / ×1 / ×1.18），字重可选默认 / 常规 / 中等 / 加粗；偏好保存后刷新仍生效。

### 变更

- 动效主题的百分比默认字号收敛至原来的约 82%，不再压过任务标题；百分比仍随宿主字号缩放。
- 偏好新增 `pctSize` / `pctWeight`，进度条与轮末提示条内百分比同步更新。

### 测试

- 相关回归测试增至 77 项通过；实机测试了「大 + 加粗」与「小 + 常规」组合。

## [0.6.3] - 2026-12-27

### 变更

- **主题重做**：删除被反馈为刺眼的 `暖纸 paper`；替换观感普通的 `纸刊 editorial`、`午夜场 noir`、`汽水 sorbet`、`青柠信号 acid` 四套初版主题，改为低亮度的 **日蚀 `eclipse`**、**深海 `abyss`**、**夜莓 `velvet`**、**青瓷 `celadon`**，各带独立画布动效、排版与配色。
- **点阵星云 `matrix` 重写**：改为低亮度深靛星空、柔和星云、倾斜粒子星河与缓慢旋转星点，移除规则点阵网格、扫描线与进度前沿亮线；继续支持减少动效时只画静态一帧。
- 四套新主题继续使用 `--pd-fs-*` 与宿主内容字号变量派生字体层级，并共用模块级 rAF 调度、隐藏停帧与离屏跳帧。

### 测试

- 更新主题切换、旧键回退、画布类名、字号变量与网格布局测试；合计 76 项通过，实机核对新主题展开与紧凑状态。

## [0.6.2] - 2026-12-27

### 新增

- 初版新增 `纸刊 editorial`、`午夜场 noir`、`汽水 sorbet`、`青柠信号 acid` 四套主题并加入主题设置网格；该批主题随后在 0.6.3 按视觉反馈整体重做。

### 变更

- 主题设置面板改为自适应网格排列，避免横向空间不足；新主题沿用全局字号变量。

### 测试

- 合计 76 项通过，实机核对主题切换与紧凑状态。

## [0.6.1] - 2026-12-27

### 变更

- **主题字体与显示比例适配**：进度条与轮末提示条跟随宿主文本/代码字体变量与 `--dsh-content-font-size` 派生字号层级；按钮高度、进度轨、图标、间距与圆角按比例缩放，控件字体不再写死像素。
- **布局响应**：进度条宽度对齐输入框并按容器宽度回退次要信息与设置项；新增 `@container` 响应规则，窄分栏与大字号下自动换行。
- **视觉精修与 DSH 0.4.0-rc.1 深度适配**：收敛动效皮肤发光、描边与高亮色；核对 0.4.0-rc.1 宿主服务、槽位、持久化布局与字体变量契约，`engines.dsh` 纳入 0.4.0-rc.1 范围。
- 版本升至 0.6.1，描述与 README 同步。

### 测试

- 新增字体变量回退链、字号比例、宽度公式与容器查询测试；合计 76 项通过。

## [0.6.0] - 2026-12-27

### 变更

- **适配 DSH 0.4.0-rc.1**：按 0.4.0-rc.1 发布包源码逐项核对宿主契约（`sessionController` / agent-loop / `sessionAutoResume` / `goals` / `subagents` / webserver / 会话持久化文件布局 / 客户端槽位与模块表 / 3 个 `--dsh-composer-*` CSS 变量），离线调用无需改动；`package.json` 的 `engines` 增加 `"dsh": ">=0.3.0-rc.5 <0.3.1 || >=0.4.0-rc.1 <0.5.0"`。当前实机运行版本为 0.3.0-rc.5，0.4.0-rc.1 的实机复核待桌面端升级后进行。
- **动效画布性能：共享单 rAF 循环**。`client.js` 新增模块级调度器（`fxJobs` / `fxStep` / `fxSchedule` / `fxRegisterJob`）：所有「极光流 / 点阵星云」进度条共用同一 `requestAnimationFrame` 循环（约 30fps 节流），不再每个画布各起一条；页面隐藏（`visibilitychange`）停帧、回到可见恢复；`IntersectionObserver` 判定离屏的画布跳过绘制；最后一个画布卸载时取消挂起帧并解绑 `visibilitychange`；`prefers-reduced-motion: reduce` 仍只静态绘制一帧；尺寸仅在 `ResizeObserver` / window resize 后重新测量（`sizeDirty`），常规帧不再读 `getBoundingClientRect`。
- 版本升至 0.6.0；描述同步（共享 rAF、隐藏停帧、离屏跳帧、DSH 0.3/0.4 兼容）。

### 测试

- `tests/dock.test.mjs` 新增 3 项性能回归测试（共 26 项，总 74 项）：多画布共享同一个 rAF（一次挂起、一次续排，帧内驱动两个画布各绘制一次，卸载后取消帧并解绑监听）；页面隐藏 `cancelAnimationFrame` / 可见后恢复绘制，以及减少动效模式不建循环；`IntersectionObserver` 离屏画布跳过绘制、回到视口恢复调度。
- 测试 harness 扩展：`loadPlugin` 可注入 `requestAnimationFrame` / `cancelAnimationFrame` / `matchMedia` / `IntersectionObserver`，`document` 监听器可记录与派发（`fireDoc('visibilitychange')`）。

### 文档

- 根 `README.md`、包 `README.md` 同步测试数 71→74（dock 23→26）、兼容范围与验证口径、动效画布共享调度说明；`CHANGELOG.md` 新增本节。

## [0.5.0] - 2026-12-27

### 新增

- **三套独立动效皮肤**（可与原有 5 套配色并存的 `THEMES` 共 8 套，`data-pd-theme` 切换，偏好仍存 `dsh-session-progress:prefs:v1`，白名单校验）：
  - **极光流 `aurora`**：旋转极光边框（`@property --pd-aurora-angle` 驱动 `conic-gradient` 扫光）、进度轨流动光带，以及 `<canvas>` 实时绘制的极光幕布（多层彩色光带 + 星点，2D Canvas 零依赖，按 dock 尺寸与 DPR 自适应）。
  - **点阵星云 `matrix`**：进度轨点阵闪耀、`<canvas>` 实时点阵星云（发光格点 + 扫描波 + 数据雨，亮/暗主题自动切换发光 / 点彩配色）。
  - **液态金属 `chrome`**：金属扫光边框、标题与进度填充的流光渐变，纯 CSS 零画布。
- 画布 `aria-hidden="true"`、`pointer-events:none`，不参与命中测试与无障碍树；`prefers-reduced-motion: reduce` 时停用画布与装饰动画；组件卸载 / 切换到其它主题时取消动画帧并清理；仅极/点阵动效皮肤渲染画布，不改变任何控制按钮、诊断块、轮末提示条与无障碍属性。
- 可编辑预览页 `design/preview/v0.5-skins-preview.html`（直接加载真实 `client.js` 与真实 CSS/画布绘制代码）与实拍图 `design/v0.5-skins-preview.png`。

### 测试

- `tests/dock.test.mjs` 新增 2 项回归测试（共 23 项，总 71 项）：三套动效皮肤正常运行状态下均渲染画布（`aria-hidden`、带绘制内容）、`prefers-reduced-motion` 时可正常渲染不报错、暂停态仍出现「继续」按钮与诊断块且不出现「暂停/终止」、旧主题 `paper` 不渲染画布；切换主题会取消上一主题的动画帧。
- 假 React 运行时补齐 `canvas` 节点与 `getContext('2d')` 录制桩、`matchMedia`、`requestAnimationFrame/cancelAnimationFrame`，不依赖真实浏览器。

### 文档

- 根 `README.md` 与包 `README.md` 同步：主题数 5→8（列明三套动效皮肤与降级行为）、测试数 69→71（activity 27 / live 5 / dock 23 / control 16）、偏好 `theme` 可选取值；`package.json` 版本升至 0.5.0，描述与关键词同步。

## [0.4.1] - 2026-12-27

### 修复

- **轮末提示条不再滞留旧错误**：在进度条或轮末提示条上点「继续 / 重试并继续」成功后，或会话实况推进到新一轮运行中（进度条经 `/live`、SSE 拿到新快照并广播）时，上一轮的错误提示条立即退场，不再与已恢复运行的进度条互相打架；已恢复但控制能力为 false 时文案改为「会话已恢复运行：等待本轮完成即可」。
- 进度条与轮末提示条共享同一份每会话实况快照（`client.js` 内 liveBus），新增 2 项回归测试（`tests/dock.test.mjs` 现 21 项）。

## [0.4.0] - 2026-12-27

### 新增

- **错误诊断**：新增纯函数诊断层 `shared/diagnosis.js`，保留宿主 `turn/end` 的结构化错误码、HTTP 状态、请求 ID、重试等待与中止原因，映射为「类别 + 原因 + 结论 + 结论徽标（可重试 / 需先处理 / 可继续）+ 建议动作」；`/live` 增加 `diagnosis`，`/turn` 与控制响应同步返回。
- **会话控制**：新增 `control.js`，在进度条操作区提供「暂停」「终止」「继续」按钮；`POST /plugins/dsh-session-progress/control` 经宿主公开服务（`sessionController`、`goals`、`subagents`、`sessionAutoResume`）执行暂停、终止与继续，并带同会话互斥、同动作结果复用、能力判定（`control`）与错误映射（400/403/404/405/409/413）。
- **重启后一键继续**：非活会话或宿主已空闲但事件仍停在 `running` 时按「已中断 / `HOST_RESTARTED`」呈现；点击「继续」由宿主按需恢复会话并投递续做，无需在输入框发命令。用户暂停 / 终止分别呈现为 `stopped` / `terminated`。
- **轮末提示条升级**：展示错误码、原因、结论与「继续 / 重试并继续」按钮；失败提示与按钮旁给出可见错误，6 秒后自动清除。
- **测试**：新增 `tests/control.test.mjs`（16 项），`tests/dock.test.mjs` 增至 19 项，共 67 项；`tests/live.test.mjs` 覆盖 `/control` 路由注册。

### 变更

- `GET /live`、`GET /turn`、`GET /stream` 响应新增 `control` 字段；SSE 指纹纳入控制能力变化。
- `shared/activity.js` 的 `normalizeTurnEnd` 保留错误码与中止原因，新增 `stopped`、`terminated` 状态与 `diagnosis`；进度条根节点增加 `data-state`。
- `package.json` 版本升至 0.4.0，新增导出 `./control.js`、`./shared/diagnosis.js`，`files` 纳入 `control.js`。

## [0.3.0] - 2026-12-26

### 变更

- 包名由本地作用域标识改为可公开发布的 `dsh-session-progress-plugin`，bundle 注册与客户端模块 id 同步更新；HTTP 路由 `/plugins/dsh-session-progress/*` 与浏览器偏好键保持不变。
- 插件显示名统一为「DSH 会话进度插件」；图标无障碍标签、文档标题、包描述与源码注释同步更新。
- 开源整理：补齐根 LICENSE、CONTRIBUTING、CODE_OF_CONDUCT、SECURITY、CHANGELOG、Issue / PR 模板、CI 工作流与 `.gitignore`。
- 文档移除本机绝对路径与内部部署细节，改为通用的安装与开发说明；测试中不再出现旧内部工具名称，替换为中性的未知工具调用用例。
- README 按 GitHub 与插件市场描述习惯重写开篇：突出**非官方社区会话插件**声明，新增「它能帮你做什么」「功能一览」「会话插件附带内容」「它不会做什么（边界与模型体验）」等说明；`package.json` 描述同步标注非官方。
- `package.json` 增加 `engines`（Node.js ≥ 22.15）、`repository`、`homepage`、`bugs`、`author` 元数据，并将 `private` 设为 `false`；仓库地址指向 https://github.com/ammife/dsh-session-progress-plugin 。
- 许可证由 MIT License 变更为 **MITNC-1.0（MIT + NO CLAUDE License）**（source-available，非 OSI 开源许可）：根目录与 npm 包内 `LICENSE` 同步替换，`package.json` 的 `license` 改为 `SEE LICENSE IN LICENSE`，README 徽标、贡献授权口径同步更新。

### 修复

- 修正插件图标 `aria-label` 仍为旧名称的问题。
- 修正文档中 Node.js 版本要求（zstd 解压需要 Node.js ≥ 22.15，而非 ≥ 20）。

## [0.2.0] - 2026-12-26

### 新增

- **SSE 实时推送**：新增 `/plugins/dsh-session-progress/stream`，实时推送本轮 `live` 变化；失败自动回退 `/live` 轮询。
- **本轮遥测**：token 用量与缓存命中率、工具调用与失败率、步骤数、代码改动量、轮次节奏与历史趋势。
- **健康度雷达**：基于真实信号的 0–100 分与提醒条；ETA 置信度。
- **子智能体逐个进度**：增量扫描子会话日志，汇总状态、进度与剩余用时。
- **复制进展摘要**与偏好设置扩展（遥测、健康信号、接管任务清单等开关）。
- **接管原生任务清单（可逆）**：进度条可见且开关开启时隐藏宿主 todo 面板，由插件进展线呈现同一份待办。

### 变更

- 进展线收敛为 `plan`（按本轮待办）与 `adhoc`（无计划两点线）两种，不再把无计划任务硬套工程阶段。
- 视觉系统 v2「工作台仪表」：纵向任务清单、长清单折叠与展开、可收缩为单行摘要、5 套主题。
- 全面独立：移除对旧版任务看板及其交付洞察功能（交接档案、预检、注意力队列）的依赖，只保留真实会话实况能力；服务接口精简为 `live`、`liveWithAgents`、`refreshChildIndex`、`readEvents`、`warm`、`turnSummary`。

### 移除

- 移除旧版任务看板插件及其源码、文档与相关界面；独立化为单一会话进度插件。

## [0.1.0] - 2026-12-26

### 新增

- 对话页输入框上方进度条（`conversation.input.dock`）：按本轮真实事件显示状态、进度、自适应进展线、ETA、复杂度与子智能体。
- 每轮结束提示条（`conversation.chat.turnTail`）。
- Host 服务 `sessionProgress` 与 `/plugins/dsh-session-progress/live`、`/turn` 路由，读取活会话快照与磁盘会话日志（zstd）。
- 主题与显示偏好（`localStorage`）。

[0.3.0]: https://github.com/ammife/dsh-session-progress-plugin/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ammife/dsh-session-progress-plugin/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ammife/dsh-session-progress-plugin/releases/tag/v0.1.0
