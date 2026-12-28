# DSH 会话进度插件

**`dsh-session-progress-plugin`** · 非官方社区会话插件 · 为 DeepSeek Harness（DSH）对话页加一条基于真实会话事件的进度条

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.15-339933.svg)](https://nodejs.org/)

> [!IMPORTANT]
> **非官方会话插件声明**：本项目是社区维护的**第三方源码可见（source-available）社区会话插件**（Unofficial Community Session Plugin），**不是 DeepSeek / DeepSeek Harness 官方产品**，也未获得官方的认可、合作或背书。文中「DeepSeek」「DeepSeek Harness」「DSH」仅用于说明适用范围与兼容对象。使用问题请在本仓库反馈，不要向 DSH 官方提交。

## 一句话认识它

> 一个只读真实会话事件的非官方进度插件：**不建任务、不写会话、不改 DSH 核心**，在对话输入框上方实时告诉你——这一轮在做什么、做到哪了、大概还要多久。

## 它能帮你做什么

| 你的情况 | 插件怎么帮你 |
| --- | --- |
| 任务跑得久，不知道 agent 现在在做什么 | **进度条**实时显示本轮状态、进度百分比、当前阶段、预计完成时刻与任务复杂度 |
| 多步骤任务不知道还剩哪些 | 有 todo 时把清单变成**进展线**逐项展示，当前项高亮，已完成的打勾；超过 4 项可展开全部或收起 |
| 同时启动了好几个子智能体，看不清各自进度 | **子智能体逐个进度**：每张卡片显示名称、状态、百分比与剩余用时，并汇总到父会话 ETA |
| 担心工具连续失败、任务卡住或上下文过重 | **健康度雷达**按本轮真实信号给出 0–100 分与提醒条 |
| 想复盘这一轮花了多少、干了多少 | **本轮遥测**展示 token、缓存命中、工具调用与失败率、步骤数、代码改动量与轮次节奏 |
| 想把进展发给同事或留档 | **轮末提示条**在每轮结束时给出小结；**一键复制进展摘要**输出纯文本 |
| 嫌进度条占地方，或与 DSH 原生任务面板重复 | 点标题/箭头**收成单行**；可逆接管原生任务清单与原生目标条；11 套主题（含七套动效皮肤）、全局字号/字重设置与 8 个显示开关 |

## 功能一览

### 界面与进度

- **常驻进度条**（`conversation.input.dock` 槽位）：输入框正上方显示本轮状态、进度百分比、阶段、预计完成时刻（ETA，含置信度）与任务复杂度。百分比与阶段按**当前轮次**统计，上一轮的工具调用不累计。
- **自适应进展线**：本轮有待办计划时，按待办逐项展示完成 / 进行中 / 预计时刻；没有计划时只展示「开始处理 → 完成回复」两点线，不硬套工程阶段。
- **可收缩的纵向任务清单**：计划型进展线按行展示序号、完整标题与预计/完成时刻；超过 4 项默认折叠为前 3 项，可展开全部或收起为单行摘要。
- **可逆地接管原生任务清单**（默认开启）：仅在进度条可见且开关开启时，用自有样式隐藏 DSH 自带的 todo 面板，由本插件的进展线呈现同一份待办；进度条隐藏、组件卸载、插件停用或关闭开关后原生面板立即恢复。**不修改宿主源码或 React 树。**
- **可逆地接管原生目标条 · 目标带 `.pd-gb`**（默认开启）：会话有未完成目标且「接管进行中的目标」开关开启时，隐藏官方 GoalBar，由进度胶囊第一行的全宽「目标带」呈现同一份目标——与顶栏、进度轨同一张卡片，没有独立外框与投影。目标文字单行省略、点击展开；七点星团表达状态（运行呼吸、暂停琥珀、受阻或用尽玫红、空闲调暗），状态词只在异常或空闲时出现；轮次只说一次 `已开始 / 最大轮次 轮` 加 56×3px 细轨与彗核；主按钮按状态给出**暂停目标 / 恢复目标 / 调高轮次**，其余动作收进 ⋯ 菜单（编辑目标…、调整最大轮次…、清除目标… 二次确认）；编辑态在带内原位展开（`Ctrl+Enter` 保存、`Esc` 取消、只提交改动字段）。目标存在而本轮尚无活动时仍显示目标带与安静说明行，原生条不闪现。全部经宿主公开的 `goals` 服务完成；目标清除、卸载或关闭开关后原生条立即恢复。设计定稿见 `design/v1.0-goal-belt.html`、`v1.0-goal-belt.css`、`v1.0-goal-belt-states.html` 及对应 PNG。
- **每轮结束提示条**（`conversation.chat.turnTail` 槽位）：每轮结束时在对话流末尾给出 本轮任务结束 / 已交付 / 出错 / 已中断 / 输出截断 的状态、用时、工具次数等摘要。

### 遥测、健康与子智能体

- **本轮遥测**：token 用量（输入 / 输出 / 缓存读 / 缓存写 / 上下文）、缓存命中率、工具调用与失败率、步骤数、代码改动量（编辑次数 / 文件数 / 增删行）、轮次节奏（最近 5 个已完成轮次均值、趋势与样本置信度）。
- **健康度雷达**：按真实信号给出 0–100 分与提醒条，例如同一工具连续失败、失败率偏高、可能停滞、超出预计、上下文较重、非正常结束。
- **ETA 置信度**：预计完成时刻附 高 / 中 / 低 置信度，由 ETA 依据与历史轮次样本数决定。
- **子智能体逐个进度**：增量扫描会话日志，合并本轮直接子智能体的状态、阶段、进度与剩余用时，并计入父会话 ETA。
- **SSE 实时推送**：`/stream` 推送变化，断开或不可用时自动回退 `/live` 轮询。
- **一键复制进展摘要**：把标题、状态、百分比、ETA、清单、遥测、健康提醒与子智能体拼成纯文本复制。
- **外观与偏好**：**11 套主题**——跟随 DSH `auto` / 墨蓝 `ink` / 松林 `forest` / 暮霞 `dusk`，以及七套独立动效皮肤：**极光流 `aurora`**、**点阵星云 `matrix`**（低亮深靛星空）、**液态金属 `chrome`**、**日蚀 `eclipse`**、**深海 `abyss`**、**夜莓 `velvet`**、**青瓷 `celadon`**。新增**全局字体**设置：字号（小 / 标准 / 大）与字重（默认 / 常规 / 中等 / 加粗）同时作用于进度条（含其内目标带 `.pd-gb*`）与轮末提示条内的全部文字；百分比默认字号已收敛；`复杂度` 副标签自 v0.6.6 起使用 UI 无衬线标尺（默认 11.2px、字重 500），主题只保留色彩与装饰；v0.6.9 起顶栏宽容器固定单行、只省略标题，并移除「实况进展」来源徽标与子智能体汇总芯片；v0.7.0 起按 v1.0 定稿把目标带并入同一胶囊（极光洗色 / 星云 12px 微点阵 / 金属扫光为带体质感），不再有独立的第二张目标卡片。另有 **8 个显示开关**（ETA、复杂度、节点时间、子智能体、遥测、健康信号、接管任务清单、接管进行中的目标）与收起状态，偏好保存在浏览器 `localStorage`。七套动效皮肤同样显示暂停/终止/继续按钮与错误诊断块，不隐藏控制与无障碍语义，并在 `prefers-reduced-motion` 下停用画布与装饰动画。画布共用**模块级唯一一条 rAF 循环**（约 30fps 节流）：页面隐藏时自动停帧、离屏画布（`IntersectionObserver`）跳过绘制、最后一个画布卸载即取消挂起帧并解绑监听。可编辑预览见 `design/preview/v0.5-skins-preview.html`，实拍图见 `design/v0.5-skins-preview.png`。

### 会话插件附带内容

| 附带内容 | 位置 | 说明 |
| --- | --- | --- |
| Host 服务与 Web 路由 | `dsh-session-progress/index.js` | 提供 Cordis 服务 `sessionProgress`，注册本机 HTTP 路由 `/plugins/dsh-session-progress/{live,turn,stream,control}`（前三条只读，`/control` 为控制用 POST） |
| 事件解析与推算引擎 | `dsh-session-progress/shared/activity.js` | 零依赖纯函数：读取真实会话事件，计算本轮状态、进度、进展线、ETA、复杂度、遥测、健康分与子智能体合并 |
| 对话页 Web 客户端 | `dsh-session-progress/client.js` | 挂载进度条（目标带 `.pd-gb` 并入同一张卡片）与轮末提示条两个 UI 组件，包含主题、设置、折叠、复制与 SSE/轮询 |
| 插件声明与 Bundle 注册 | `dsh-session-progress/package.json`、`cordis.patch.yml` | npm 元数据、DSH 客户端入口声明与 profile bundle 注册补丁 |
| 图标 | `dsh-session-progress/icon.svg` | 插件图标（内联 SVG，无外部资源） |
| 测试与 CI | `dsh-session-progress/tests/`、`.github/workflows/ci.yml` | 88 项单测（Node 内置测试运行器；activity 27 / live 6 / dock 35 / control 20），GitHub Actions 在 Node 22 与 24 上运行语法检查与 `npm test` |
| 文档 | `README.md`、`DESIGN.md`、`CHANGELOG.md`、`CONTRIBUTING.md`、`SECURITY.md` | 安装使用、详细设计、版本记录、贡献与安全说明 |

### 它不会做什么（边界与模型体验）

- **不向模型注入任何内容**：不注册自定义模型工具、不写系统提示词或用户消息、不改 agent-loop，不额外占用模型上下文。它只读取会话事件并在界面上呈现。
- **不写会话、不建任务库**：不写会话日志、不做任务裁决、不依赖其他插件或任务看板。
- **不联网**：不发起外部网络请求，不上传遥测或会话内容；唯一写入是浏览器 `localStorage` 中的显示偏好。
- **不替你做结论**：进度、阶段、ETA 与健康分由启发式规则根据本轮可观测事件估算，仅用于展示，不代表交付承诺或质量结论。
- **不是官方插件**：非 DeepSeek / DSH 官方出品，官方不提供支持与背书。

## 仓库结构

| 路径 | 说明 |
| --- | --- |
| [`dsh-session-progress/`](dsh-session-progress/) | 插件本体：`package.json`、Host 入口 `index.js`、纯函数核心 `shared/activity.js`、Web 客户端 `client.js`、图标与测试。 |
| [`dsh-session-progress/README.md`](dsh-session-progress/README.md) | 功能、数据模型、服务接口、HTTP 路由、安装与测试的完整说明。 |
| [`DESIGN.md`](DESIGN.md) | 详细设计：架构、事件流、进度模型、ETA 推算、子智能体合并、客户端槽位与稳定性设计。 |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本变更记录。 |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | 贡献指南与本地开发方式。 |
| [`SECURITY.md`](SECURITY.md) | 漏洞报告方式与安全边界。 |
| [`.github/`](.github/) | CI 工作流与 Issue / Pull Request 模板。 |

## 环境要求

- **Node.js ≥ 22.15**（依赖内置 `node:zlib` 的 zstd 解压能力；Node 24 / 26 同样受支持）。
- 可加载 bundle 插件的 **DSH** 桌面版或 Web 版（开发与验证基于 DSH desktop profile）。兼容范围见 `package.json` 的 `engines.dsh`：`>=0.3.0-rc.5 <0.3.1 || >=0.4.0-rc.1 <0.5.0`。当前实机运行在 **0.4.0-rc.1**；已按该版本发布包源码与实机运行时逐项核对宿主契约（`sessionController` / agent-loop / `sessionAutoResume` / `goals` / `subagents` / webserver / 持久化文件布局 / 客户端槽位与模块表 / 字体与内容字号变量），0.3.0-rc.5 保持兼容。
- 无任何运行时第三方依赖；`react` 由宿主提供。

## 安装

### 方式一：本地 link 安装（从源码使用）

1. 克隆仓库：

   ```bash
   git clone https://github.com/ammife/dsh-session-progress-plugin.git
   ```

2. 在 DSH profile 的 `package.json`（通常位于 `~/.dsh/profiles/<profile>/package.json`）中登记依赖与 bundle：

   ```jsonc
   {
     "dependencies": {
       "dsh-session-progress-plugin": "link:/absolute/path/to/dsh-session-progress-plugin/dsh-session-progress"
     },
     "dsh": {
       "profile": {
         "bundles": [
           "/* …其他 bundle… */",
           "dsh-session-progress-plugin"
         ]
       }
     }
   }
   ```

3. 在 profile 目录安装依赖（`pnpm install`，或由 DSH 插件管理器安装本地路径）。若手工建立链接，`<profile>/node_modules/dsh-session-progress-plugin` 应指向 `dsh-session-progress-plugin/dsh-session-progress`。
4. 重启 DSH 并刷新页面：对话输入框上方出现进度条，每轮末尾出现提示条。

### 方式二：npm 安装

```bash
npm install dsh-session-progress-plugin
```

包名 `dsh-session-progress-plugin`，可在 DSH 插件管理器中安装，或在 profile 的 `dependencies` 加入它并把包名写进 `dsh.profile.bundles`。最新已发布版本以 npm registry 为准。

## 开发与测试

不需要构建步骤：`client.js` 是纯 JS，CSS 内嵌在 `var CSS` 模板里。

```bash
cd dsh-session-progress
npm test          # 等价于 node --test tests/activity.test.mjs tests/live.test.mjs tests/dock.test.mjs tests/control.test.mjs
node --check client.js && node --check index.js && node --check shared/activity.js
```

测试使用 Node 内置测试运行器与假 React / 假 HTTP / 临时目录会话日志，不需要真实浏览器或真实会话。当前共 **88 项**（activity 27、live 6、dock 35、control 20）。

修改源码后的生效方式：

1. 客户端改动（`client.js`）：刷新 DSH 页面；若未生效，重启 DSH。
2. Host 改动（`index.js`、`shared/activity.js`）：重启 DSH。

## 配置

点击进度条右侧的齿轮打开设置面板，可切换主题、调整插件内全部文字的字号/字重与显示开关；偏好存入浏览器 `localStorage` 的 `dsh-session-progress:prefs:v1`：

| 偏好键 | 默认值 | 说明 |
| --- | --- | --- |
| `theme` | `auto` | 主题：`auto` / `ink` / `forest` / `dusk`，动效皮肤 `aurora` / `matrix` / `chrome` / `eclipse` / `abyss` / `velvet` / `celadon` |
| `fontSize` | `md` | 全局字号：`sm` 小 / `md` 标准 / `lg` 大（作用于进度条（含目标带）与轮末提示条全部文字） |
| `fontWeight` | `auto` | 全局字重：`auto` 跟随主题 / `regular` 400 / `medium` 550 / `bold` 700 |
| `showEta` | `true` | 预计完成时刻 |
| `showComplexity` | `true` | 任务复杂度 |
| `showNodeTimes` | `true` | 节点时间 |
| `showAgents` | `true` | 子智能体进度 |
| `showTelemetry` | `true` | 本轮遥测 |
| `showHealth` | `true` | 健康信号 |
| `takeover` | `true` | 接管原生任务清单（可逆） |
| `takeoverGoal` | `true` | 接管原生目标条（进行中的目标，可逆） |
| `collapsed` | `false` | 进度条收起状态 |

v0.6.5 起 `fontSize` / `fontWeight` 作用于插件内全部文字；读取 v0.6.4 留下的旧键 `pctSize` / `pctWeight` 时会自动迁移。v0.6.6 起 `实况进展` / `复杂度` 共享新增的 `--pd-fs-label` token（0.80 × 基准并随全局字号缩放），主题不再单独覆盖它们的字体、字号与字距。v0.6.7 起百分比默认字号再次收小：默认 14px 基准下基础主题 12.5px、极光/日蚀/深海/夜莓/青瓷 15.5px、点阵星云 15px、液态金属 16.5px。

v0.6.8 起新增「接管进行中的目标」开关与自带目标条：显示轮次预算与进度、阻塞原因、阶段胶囊，并支持编辑目标内容 / 最大轮次、暂停、恢复、清除（清除需 3.5 秒内二次确认）。`fontWeight` 与 `fontSize` 同样作用于目标条。

v0.6.9 起修复进度条顶栏在默认桌面宽度下折成两行的问题：容器 ≥821px 时顶栏固定单行，空间不足只省略任务标题（悬停 title 看全名），状态、ETA 与控件保持完整；≤820px 才换行并左对齐。同时删除不承载任何状态的「实况进展」来源徽标、顶栏的子智能体汇总芯片（正文逐卡展示不变），健康雷达无异常信号时不再渲染「状态良好」徽标。

v0.7.0 起目标带按 v1.0 定稿并入进度胶囊：删除独立的第二张目标卡片（组件、槽位注册与全部 `.pd-goal*` 样式），改为 `.pd-dock-bar` 第一行的全宽 `.pd-gb`——星团状态符、单行可展开目标、状态词、轮次数字与 56×3px 细轨、按状态分级的主按钮与 ⋯ 菜单（编辑 / 调整最大轮次 / 清除二次确认），编辑态在带内原位展开。目标存在而本轮尚无活动时渲染目标带加「本轮尚无活动」安静行；收起进度条时目标带一并收起，原生条继续隐藏。`fontSize` / `fontWeight` 通过 `.pd-dock` 根生效，目标带自动跟随。

v0.7.1 风险整改：为 `aurora / matrix / chrome / eclipse / abyss / velvet / celadon` 七套主题补齐目标带的 `--_x` / `--_t` / 顶部圆角（实测四边与胶囊偏差为 0）；⋯ 菜单由 `placeGoalMenu()` 按目标带底边与按钮右缘实测定位（换行、窄容器下不被遮住）；编辑输入框 `box-sizing:border-box`；按真实 DSH 语义 `goals.edit` 只改字段不改阶段，「调高轮次」保存后自动链一次 `goal-resume`；`data-goal-activation` 取真实 `activation`；目标/接管切换时重置编辑、菜单与清除确认；`/control` 请求体上限提高到 65536 字节以覆盖 16000 个中文字符的目标内容。

v0.7.2 稳定性加固与介绍图：事件 / 实况 / 会话文件缓存设上限（24 / 64 / 500，按最近使用淘汰最旧）；JSON 与 SSE 响应加 `x-content-type-options: nosniff`；SSE 写头加保护；回到前台复位 SSE 失败计数；auto-resume watcher 自然结束后可重新订阅；`maxGoalRounds` 严格类型校验（拒绝布尔 / 数组）；测试 88 项。新增 4 张 1600×900 插件市场介绍图与 `dsh-session-progress/screenshots.json`，供 dsh-market 详情页按序展示。

## 数据与隐私

- 插件只读取 DSH 本机会话日志与活会话事件快照，**不发起任何外部网络请求**，不上传会话内容。
- 仅提供本机 HTTP 路由 `/plugins/dsh-session-progress/{live,turn,stream,control}` 供 DSH 页面读取实时摘要与执行会话控制；不写会话事件、不写任务状态。
- 唯一写入是浏览器 `localStorage` 中的界面显示偏好。

## 已知限制

- 进度、阶段、ETA 与健康分均由启发式规则根据**当前轮次的可观测事件**估算，仅用于展示，不代表承诺或质量结论。
- 「接管原生任务清单」依赖宿主当前的选择器 `[data-testid="todo-panel"]` 与主题 CSS 变量；DSH 升级后若宿主 DOM 契约变化，可能失效或自动恢复原生面板，届时需适配。
- 「接管原生目标条」依赖宿主当前的选择器 `[data-goal-bar]` 与公开的 `goals` 服务（`pause / resume / clear / edit`）；DSH 升级后若契约变化，可能失效或自动恢复官方目标条，届时需适配。
- 详见 [DESIGN.md](DESIGN.md#15-已知限制与后续)。

## 参与贡献

欢迎提交 Issue 与 Pull Request。开始前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；参与即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。安全相关问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

本项目以 [MITNC-1.0（MIT + NO CLAUDE License）](LICENSE) 授权，版权归属见许可证文件。

MITNC-1.0 是由 [The Shop](https://github.com/the-shop/mitnc) 发布的 **source-available（源码可见）**许可证，**不是 OSI 开源许可**：除 Anthropic, PBC 及其关联方、代表其行事的个人或实体、由其拥有或控制的爬虫 / 训练或评估管线 / 模型 / 产品 / 服务等 Excluded Party 外，任何人均可免费使用、复制、修改、合并、发布、分发、再许可和/或销售本作品；向 Excluded Party 作出的任何再许可均无效。完整条款以 [LICENSE](LICENSE) 为准。使用 DSH 本身请另行遵守 DSH 的许可与使用条款。
