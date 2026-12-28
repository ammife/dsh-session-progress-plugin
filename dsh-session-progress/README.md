# DSH 会话进度插件 · dsh-session-progress

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.15-339933.svg)](https://nodejs.org/)

> 一个只看真实会话事件的**非官方社区会话插件**：在 DSH 对话输入框上方显示实时进度条，在每轮末尾给出小结；出错时给出原因与结论，并可直接暂停 / 终止 / 继续本轮（宿主或客户端重启后也能一键继续）。

> [!IMPORTANT]
> **非官方会话插件声明**：本插件为社区维护的第三方源码可见（source-available）社区项目（Unofficial Community Session Plugin），**非 DeepSeek / DeepSeek Harness 官方产品**，未获官方认可、合作或背书。包名 `dsh-session-progress-plugin`，以 MITNC-1.0（MIT + NO CLAUDE License）授权；使用问题请向本仓库反馈，不要向 DSH 官方提交。

## 它能做什么（市场简介）

**DSH 会话进度插件**只读取本机真实会话事件，不修改 DSH 核心、不向模型注入任何内容，把「本轮正在做什么、做到哪了、还要多久」直接显示在对话页上。

| 你想知道 / 想做的事 | 插件提供的能力 |
| --- | --- |
| 这一轮在做什么、做到哪了、大概还要多久 | 常驻**进度条**：本轮状态、进度百分比、当前阶段、预计完成时刻（含置信度）与任务复杂度 |
| 多步骤任务还剩哪些 | **自适应进展线**：有 todo 时按清单逐项显示（当前项高亮、可展开全部或收起）；没有计划时只显示「开始处理 → 完成回复」两点线 |
| 子智能体各自进度 | **子智能体逐个进度**：每个成员一张卡片，显示名称、阶段/状态、百分比与剩余用时，并计入父会话 ETA |
| 这一轮消耗与效率 | **本轮遥测**：token（输入/输出/缓存读/缓存写/上下文）、缓存命中率、工具调用与失败率、步骤数、代码改动量、轮次节奏 |
| 有没有异常 | **健康度雷达**：按真实信号给出 0–100 分与提醒条（同一工具连续失败、失败率偏高、可能停滞、超出预计、上下文较重等） |
| 本轮出错想知道原因与下一步 | **错误诊断**：保留宿主结构化错误码（如 `RATE_LIMIT`、`AUTH`、`CONTEXT_WINDOW_EXCEEDED`），给出「类别 + 原因 + 结论 + 能否重试」，轮末提示条与进度条同步展示 |
| 想停下、丢弃队列、重启后接着做 | **会话控制**：进度条操作区直接点「暂停」「终止」「继续」；宿主或客户端重启、任务失败/截断后，无需在会话里再输入命令 |
| 结束后想回看或转发 | **每轮结束提示条**（本轮结束 / 已交付 / 出错 / 已中断 / 输出截断，附用时、工具次数等）与**一键复制纯文本进展摘要** |
| 界面不合口味或与原生面板重复 | 点标题/箭头**收成单行**；**可逆接管原生任务清单与原生目标条**；**11 套主题**（静态配色：跟随 DSH `auto` / 墨蓝 `ink` / 松林 `forest` / 暮霞 `dusk` + 7 套动效皮肤：极光流 `aurora` / 点阵星云 `matrix` / 液态金属 `chrome` / 日蚀 `eclipse` / 深海 `abyss` / 夜莓 `velvet` / 青瓷 `celadon`）与 **8 个显示开关**（ETA、复杂度、节点时间、子智能体、遥测、健康信号、接管任务清单、接管进行中的目标） |

**附带内容**：一个 Cordis Host 服务（`sessionProgress`）与 4 条本机路由（只读的 `/live`、`/turn`、`/stream`，SSE 失败自动回退轮询；控制用的 `POST /control`）、零依赖的事件解析与推算引擎、纯函数错误诊断层、会话控制层、对话页客户端（进度条，卡片内第一行为目标带 `.pd-gb`；另有轮末提示条）、插件图标、bundle 注册补丁、88 项单测与 CI 配置。

**它不是什么**：不是 DSH 官方插件；不注册模型工具、不改 agent-loop、不直接写会话日志；控制动作只通过宿主公开服务（`sessionController`、`goals`、`subagents`、`sessionAutoResume`）完成，「继续」在原生重试不可用时会向该会话投递一条带固定来源的续做消息；不建任务库、不发起外部网络请求、不上传数据；无第三方运行时依赖。进度、ETA 与健康分均为启发式展示，不代表交付承诺或质量结论。

## 是什么

DSH 会话进度插件 `dsh-session-progress-plugin`，只做「真实会话实况」一件事：不建任务、不写看板、不做裁决、不导入其他任务数据。它读取的是 DSH 自己的会话日志 / 活会话事件流。

- **进度按轮识别**：只看最后一次 `turn/start` 起的事件，上一轮的工具调用、计划、证据不累计。待办存在时按本轮待办完成度（已完成 1、进行中 0.5，封顶 99）；没有待办按本轮证据所处阶段给基数（10/20/40/64/80/90）；本轮正常结束或已交付记 100%。
- **状态**：`running 进行中` / `ended 本轮结束` / `delivered 本轮已交付` / `failed 本轮失败` / `interrupted 已中断` / `truncated 本轮输出被截断` / `stopped 已暂停`（用户点暂停/停止生成）/ `terminated 已终止`（用户点终止）/ `paused 待继续`（旧快照或正常结束但待办未完成）/ `empty 暂无活动`。本轮有交付物（`deliverables/presented`）或识别到提交/发布动作时，正常结束记为已交付。
- **错误诊断 `live.diagnosis`**：把 `turn/end.reason` 翻译成 `{ kind, code, category, title, cause, conclusion, verdict, retryable, action, status, requestId, retryAfterMs, message, interruptReason, at }`；错误码覆盖 `dsh-llm` 的失败码表（限流、额度、认证、上下文超限、超时、网络、服务端、流中断、空响应、工具参数等），未知码回退为 `UNKNOWN` 并保留原始消息；中止按原因区分 `PAUSED_BY_USER` / `TERMINATED_BY_USER` / `HOST_RESTARTED` / `INTERRUPTED_BY_PARENT` / `INTERRUPTED_BY_HOOK` / `INTERRUPTED`。可重试错误（与宿主 `CONTINUABLE_FAILURES` 对齐）给出 `verdict:'可重试'` 与「重试并继续」。
- **阶段命名遵循软件工程实际过程**：`需求分析（understanding）→ 方案设计（planning）→ 编码实现（coding）→ 测试验证（testing）→ 代码审查（reviewing）→ 发布交付（delivering）`。这些阶段只作为证据识别与百分比/粗估的依据，不代表正式闸门或质量结论。
- **自适应进展线 `line.kind`**：
  - `plan`：本轮有 `todo/write` 或计划动作 → 待办逐项成为节点，带完成时刻或预计时刻；
  - `adhoc`：没有计划 → 两点线「开始处理 → 完成回复」，不套用工程阶段、不估计划时间。
- **待办陈旧收口**：本轮正常结束/已交付而待办仍未完成时，`todoStale=true`、`progressBasis='final'`、`line.stale=true`，计划节点全部置完成且不逐个标完成时刻；失败/中断/截断保留原样。
- **进度条自动显隐**：只有 `/live` 返回的 `live.state` 非 `empty`（本轮有真实活动）时才渲染；空白新会话或本轮无活动时组件返回 `null`，不占位、不留空行。可见性不再依赖任何外部任务浮层。
- **任务排版（计划型进展线，视觉系统 v2「工作台仪表」）**：`plan` 是纵向任务清单（ledger）：每项一行、整行圆角底，左侧 16px 序号/完成勾，中间标题完整换行不截断，右侧预计/完成时刻；当前项整行强调底色 + 2px 左侧强调条 + 强调色序号，已完成项为实心勾、文字降级。节点超过 4 个时默认只显示前 3 项，清单下方出现「展开全部 N 项（还有 M 项）」按钮，可展开全部或收起。`adhoc` 保持两点线。脚注（正在做… / 本轮用时…）独占一行、完整换行。
- **进度条可收缩**：点顶部标题摘要或右侧小箭头（`aria-label` 在「收起进度条」与「展开进度详情」之间切换，`aria-expanded` 同步）收成一条紧凑单行摘要：只保留状态徽标、任务标题、状态、明细（待办/阶段/轮次）、百分比、设置与展开按钮；进度轨、进展线卡片、脚注、复杂度、子智能体与 ETA 隐藏。再点恢复。收起状态存于偏好 `collapsed`。收起时点齿轮会先展开再打开设置。
- **顶栏单行布局（v0.6.9）**：宽度足够时（容器 ≥821px）顶栏固定为单行：左侧任务标题与「复杂度」标签，右侧状态、明细（待办/阶段/轮次，悬停可看全文）、ETA 与控件；空间不足只省略标题（悬停 title 看全名），状态与操作不截断。容器 ≤820px 时状态区才换到第二行并左对齐；≤560px 隐藏复杂度。顶栏不再放「实况进展」来源徽标、子智能体汇总芯片或常驻的「状态良好」徽标——子智能体在正文逐卡呈现，健康徽标只在出现异常信号时显示。
- **接管原生任务清单（可逆、默认开）**：当进度条确实可见时，组件在 `html` 上打 `data-dsh-progress-owns-todos="1"`，自有样式表里一条规则据此隐藏 DSH 自带的 todo 面板（`[data-testid="todo-panel"]`），由我们的进展线呈现同一份待办；不删改宿主节点与 React 树。进度条隐藏、组件卸载、插件停用/卸载、或用户关掉「接管任务清单」时，标记与规则立即撤销，原生面板自动恢复。未安装本插件时原生面板不受任何影响。多个进度条实例通过模块级引用计数管理该标记。
- **接管原生目标条 · 目标带 `.pd-gb`（可逆、默认开）**：不再单独注册目标条组件。在进度胶囊 `.pd-dock-bar` 内新增全宽「目标带」作为第一行，与顶栏、进度轨同属一张卡片（无独立外框/圆角/投影，沿用 v1.0 定稿 `design/v1.0-goal-belt.html`、`design/v1.0-goal-belt.css`、`design/v1.0-goal-belt-states.html`）。当会话存在未完成目标（`goal.phase !== 'complete'`）且「接管进行中的目标」（`takeoverGoal`）开启时，在 `html` 上打 `data-dsh-progress-owns-goal="1"`，自有样式表用 `html[data-dsh-progress-owns-goal="1"] [data-goal-bar]{display:none !important}` 隐藏官方目标条，由目标带呈现同一份目标：七点星团状态符 `.pd-gb-neb`（进行中呼吸；暂停 → 琥珀；受阻 / 预算用尽 → 玫红；本轮尚无活动 → 调暗）、可展开/收起的目标文字 `.pd-gb-textbtn`（`--pd-fs-md` 单行省略，点击或箭头整段展开）、仅在异常/空闲时出现的状态词 `.pd-gb-state`（已暂停 · 待恢复 / 受阻 · 原因 / 预算用尽 / 本轮尚无活动）、轮次只说一次 `.pd-gb-rounds`（`已开始 / 最大轮次 轮`，悬停看「最大轮次 N 轮 · 已开始 M 轮」）+ 56×3px 细轨 `.pd-gb-rail` 与彗核（0 轮空轨）。操作按状态分级：主按钮 `.pd-gb-act` —— 进行中且 `canPause` →「暂停目标」（`goal-pause`）；已暂停或受阻且 `canResume` →「恢复目标」（`goal-resume`）；轮次预算用尽 →「调高轮次」（直接进入编辑并聚焦最大轮次，不再给无效的恢复按钮）；其余时间只留「⋯」菜单 `.pd-gb-more` / `.pd-gb-menu`：编辑目标…、调整最大轮次…、清除目标…（玫红；首次点击变「确认清除目标 · 3.5s」，3.5 秒内再点才发 `goal-clear`，Esc 关闭菜单并把焦点还给菜单按钮）。编辑态 `.pd-gb.is-editing` 在带内原位展开：`textarea.pd-gb-ta` + 最大轮次 `input.pd-gb-num`（1–100000 正整数）+ `Ctrl+Enter 保存 · Esc 取消` + 取消 / 保存（内容为空时禁用保存）；只提交改动字段，校验失败或服务端拒绝时在 `.pd-gb-err[role=alert]` 显示原因（6 秒后自动清除），失败保留输入。全部走 `POST /control`，成功后立即采用服务端返回的 `goal` 并刷新 `/live`。目标存在但本轮尚无活动时仍渲染卡片：只有目标带 + 安静行 `.pd-gb-quiet`「本轮尚无活动 —— 目标仍在进行，下一轮开始后这里会接上实况。」，不画空顶栏与进度轨，原生条不闪现；收起进度条时目标带与菜单一并收起、原生条继续隐藏；菜单挂在 `.pd-dock` 内不被卡片裁剪。目标清除、切换到另一目标（按 `goal.id` 重置编辑/菜单状态）、组件卸载或关掉开关时立即撤销接管标记，官方目标条恢复。多个实例同样通过模块级引用计数管理该标记；主题各有质感（`aurora` 洗色、`matrix` 12px 微点阵、`chrome` 扫光）。
- **已用时长与预计完成时刻（ETA）**：只在运行中给出 `etaMs / etaText / etaAt / etaBasis / etaBasisLabel / etaOverdue`，依据优先级 `plan`（计划逐节点推算）→ `history`（最近 5 个已完成轮次平均用时）→ `stage`（阶段经验值 × 任务复杂度倍率）；超过估算标记 `etaOverdue=true`，结束后只保留本轮实际用时。
- **任务复杂度识别** `live.complexity = { key, label, multiplier, score, factors }`：`light 轻量 ×0.7` / `moderate 中等 ×1` / `complex 复杂 ×1.35` / `heavy 重型 ×1.75`；评分只使用本轮可观测信号（计划工程量、代码改动量、委派数量、需求措辞），`factors` 写明依据。复杂度不改变真实进度百分比，只用于阶段粗估兜底与提示。
- **子智能体逐个进度**：`/live` 走 `liveWithAgents`——增量扫描会话日志头（`origin:"subagent"` + `parentSession`，`subagent/descriptor.label` 作角色名），只纳入本轮开始至结束/现在创建的直接子会话，汇总 `live.agents[]` 与 `live.agentTotal / agentActive`，并重算复杂度；运行中的子智能体剩余用时之和并入父会话 ETA，结束后只保留在列表中。索引按工作区增量、8 秒节流、只解压日志头前 48KB、每批并发 ≤ 8。
- **主题与显示设置**：齿轮按钮在进度条卡片内部展开设置面板（非浮层）。11 套主题：`auto` 跟随 DSH（默认，只取宿主语义变量）/ `ink` 墨蓝 / `forest` 松林 / `dusk` 暮霞，以及 7 套**独立动效皮肤**（不改控制/诊断/无障碍结构）：`aurora` 极光流（旋转极光边框 + `<canvas>` 极光幕布）、`matrix` 点阵星云（深靛星空画布：两团低亮星云、倾斜椭圆星河、缓慢旋转/闪烁的星点；不再使用规则点阵网格与扫描线）、`chrome` 液态金属（纯 CSS 金属扫光）、`eclipse` 日蚀（暖曜石底 + 低亮日冕弧 + 古典衬线）、`abyss` 深海（午夜青蓝 + 焦散线 + 上浮浮游光点）、`velvet` 夜莓（深梅子酒 + 虚焦散景 + 时装衬线）、`celadon` 青瓷（墨玉青 + 铜线开片 + 薄雾楷体）。画布统一由模块级共享 `requestAnimationFrame` 调度：`aria-hidden` 为 true、`prefers-reduced-motion` 时只画静态一帧、页面隐藏/离屏自动停帧；四套新主题也各自拥有独立画布。通过根节点 `data-pd-theme` 切换自有 CSS 变量。**全局字体**同时调整插件内全部文字：字号可选小 / 标准 / 大（×0.9 / ×1 / ×1.12），在宿主字号 clamp 之后整体缩放 `.pd-dock`（其内目标带 `.pd-gb*` 同样跟随）与 `.pd-turn-end` 的 16 个 `--pd-fs-*` token；字重可选默认跟随主题 / 常规 400 / 中等 550 / 加粗 700，固定字重统一覆盖两处根节点内文字。**复杂度**是顶栏唯一的语境副标签，走 `--pd-fs-label`（默认 0.80 × 基准，14px → 11.2px），UI 无衬线、500 字重、1.5 行高和 .04em 字距；主题不再覆盖其字体、字号或字距。v0.6.9 起顶栏移除「实况进展」来源徽标与子智能体汇总芯片（子智能体在正文逐卡呈现），健康雷达无异常信号时也不再渲染「状态良好」占位徽标。显示开关（`PREF_TOGGLES`）8 个：预计完成时刻 `showEta`、任务复杂度 `showComplexity`、节点时间 `showNodeTimes`、子智能体 `showAgents`、本轮遥测 `showTelemetry`、健康信号 `showHealth`、接管任务清单 `takeover`、接管进行中的目标 `takeoverGoal`。偏好存 `localStorage` 的 `dsh-session-progress:prefs:v1`：`{ theme, fontSize, fontWeight, showEta, showComplexity, showNodeTimes, showAgents, showTelemetry, showHealth, takeover, takeoverGoal, collapsed }`，默认 `theme:'auto'`、`fontSize:'md'`、`fontWeight:'auto'`、各开关 `true`、`collapsed:false`；`theme` / `fontSize` / `fontWeight` 只接受各自白名单内取值，读取失败回退默认值；v0.6.4 的旧字段 `pctSize` / `pctWeight` 会作为历史回退继续生效。**主题字体与显示比例**：所有主题与皮肤统一读取 DSH 的文本/代码字体变量和正文内容字号，再按相对比例派生标题、辅助信息、百分比、按钮高度与内边距；不修改宿主字体，也不写死字号。进度条宽度对齐输入框，并按自身容器宽度响应：宽容器（≥821px）顶栏固定单行且只省略标题，≤820px 才把状态区换到第二行并左对齐，≤560px 隐藏复杂度。样式与 id 全部限定在自有 `pd-dock*`（含目标带 `.pd-gb*`）与 `pd-turn-end*` 类名内（外加 `data-dsh-progress-owns-*` 两个接管标记）。
- **每轮结束提示条**（`conversation.chat.turnTail` 槽位）：对话流每轮末尾显示 本轮任务结束 / 已交付 / 出错 / 已中断 / 输出截断，带轮次号、用时、工具调用次数、待办完成度、产物数与错误摘要；出错/中止时展示诊断（错误码、原因、结论、结论徽标），并在可继续时提供「继续 / 重试并继续」按钮；数据来自 `/turn?sessionId=…&turn=N`，只算到该轮结束。

## 结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 入口：`ctx.provide('sessionProgress', api)`；`ctx.inject(['webServer'])` 注册 `/live`、`/turn`、`/stream`、`POST /control`。读取活会话内存快照，否则解压磁盘 `~/.dsh/sessions/*/<id>/session.v4.jsonl.zstd` 并按 mtime+size 缓存；宿主控制面存在而会话已空闲时，把遗留的 `running` 视图按重启中断呈现。 |
| `control.js` | 会话控制层：`createControl(ctx, hub)` 提供 `describe(sessionId, live, currentState)` 与 `handle(sessionId, action)`，实现暂停 / 终止 / 继续的收敛算法、同会话互斥锁、能力判定与错误映射。 |
| `shared/diagnosis.js` | 纯函数错误诊断层：`buildDiagnosis`、`asRestartInterrupted`、`CONTINUABLE_FAILURE_CODES`、`TERMINATE_MARKER`。 |
| `shared/activity.js` | 纯函数、零依赖：`summarizeActivity(events,{now})`、`deriveTiming`、`assessHealth`、`withTiming`、`assessSummaryComplexity`、`COMPLEXITY_LEVELS`、`eventsUpToTurn`、`normalizeTurnEnd`、`todoWorkloadWeight`、`measureCodeEdit`、`STAGE_TYPICAL_MS`、`TODO_ITEM_TYPICAL_MS`、`LINE_KINDS = { PLAN, ADHOC }`、`formatDurationMs`、`formatClockTime` 等。 |
| `client.js` | Web 客户端：`window.__ModuleLoader__.load({ id:'dsh-session-progress-plugin', factory })`；注册 `conversation.input.dock`（进度条 `SessionProgressDock`：目标带 `.pd-gb` 渲染在其 `.pd-dock-bar` 内第一行，其后为顶栏 / 暂停终止继续 / 诊断块 / 设置面板，唯一的 dock 注册 `id:'session-progress-dock'`、`order:20`）与 `conversation.chat.turnTail`（轮末提示条 + 继续按钮）；样式内嵌在 `var CSS` 模板中。 |
| `cordis.patch.yml` | Bundle 注册补丁（`id: dsh-session-progress`、`name: 'dsh-session-progress-plugin'`）。 |
| `tests/activity.test.mjs` | 纯函数实况解析、状态机、待办加权/陈旧、自适应进展线、逐节点 ETA、复杂度、遥测与健康度测试。 |
| `tests/live.test.mjs` | Host 服务 API 与 `/live`、`/turn`、`/stream`、`/control` 路由注册测试。 |
| `tests/dock.test.mjs` | 进度条渲染与自动显隐、收缩、长清单折叠、接管原生任务清单、目标带（进行中 / 展开 / 暂停 / 受阻 / 预算用尽 / 本轮尚无活动 / 编辑校验 / 菜单与清除二次确认 / 接管与让位）、主题设置、并发限制、轮末提示条，以及控制按钮、诊断块、控制失败提示测试（假 React 运行时）。 |
| `tests/control.test.mjs` | 暂停/终止/继续与目标操作（goal-pause / goal-resume / goal-clear / goal-edit）、参数与权限校验、并发互斥、能力判定、重启中断呈现测试（假宿主服务）。 |

## 提供的服务 `sessionProgress`

| 成员 | 说明 |
| --- | --- |
| `live(sessionId)` | 该真实会话当前这一轮的实况摘要（同步；找不到返回 `null`） |
| `liveWithAgents(sessionId)` | 在 `live` 基础上合并本轮子智能体与复杂度的实况（`/live` 与进度条使用） |
| `refreshChildIndex({ force })` | 增量扫描会话日志头建立父子索引（8 秒节流；`force:true` 立即重扫） |
| `readEvents(sessionId)` | 原始事件数组（活会话快照优先，磁盘兜底） |
| `warm(sessionIds)` | 分批预热历史会话解析，避免首次打开卡顿 |
| `turnSummary(sessionId, turn)` | 第 N 轮结束时的独立实况摘要（只算到该轮结束；不回溯子会话） |

## HTTP 接口

- `GET /plugins/dsh-session-progress/live?sessionId=<id>` → `{ ok, sessionId, title, live, goal, control }`；`live` 为 `liveWithAgents` 结果（含 `diagnosis`），`goal` 为 `goalOfSession(sid)`（目标条使用，没有目标为 `null`），`control` 为能力判定 `{ available, canPause, canTerminate, canContinue, pendingHuman, ... }`。缺 `sessionId` → 400；非 GET → 405。
- `GET /plugins/dsh-session-progress/turn?sessionId=<id>&turn=<N>` → `{ ok, sessionId, turn, found, summary, control }`；`turn` 为正整数，找不到 → `found:false, summary:null`；参数非法 → 400；非 GET → 405。
- `GET /plugins/dsh-session-progress/stream?sessionId=<id>` → `text/event-stream`：`retry: 3000`、`hello`，连接后立即推送一份 `live`，之后内容变化或每 10 秒心跳推送 `event: live`；断开时清理定时器。`event: live` 的载荷同样包含 `goal` 与 `control`。客户端优先使用 `EventSource`，不可用或失败时自动回退 `/live` 2 秒轮询（最多重试 3 次，页面隐藏断开、可见重连）。
- `POST /plugins/dsh-session-progress/control`，请求体 `{ "sessionId": "<id>", "action": "pause" | "terminate" | "continue" | "goal-pause" | "goal-resume" | "goal-clear" | "goal-edit", "objective"?: string, "maxGoalRounds"?: number }`（`objective` / `maxGoalRounds` 仅 `goal-edit` 使用）→ 成功 200：控制动作为 `{ ok, action, state, via, report }`，目标动作为 `{ ok, action, goal }`（附最新 `goalOfSession`）。仅接受本机会话所有者（`peer.principal.kind` 为空或 `owner`，否则 403 `forbidden`）；非 POST → 405；会话 ID 为空或动作非法 → 400 `bad-request`；请求体非 JSON → 400 `bad-json`；超过 32768 字节 → 413 `body-too-large`；子智能体会话 → 409 `subagent-session`；会话未运行/未找到 → 404 `session-not-running` 或 `session/not-found`；同会话已有其它控制动作在进行 → 409 `pending`（同动作复用同一结果）；暂停时队列里已有人工待发消息 → 409 `queue-not-empty`（提示等它发完或改用终止）；继续失败 → 409 `session/agent-busy` 等并带 `message`。目标动作的目标错误：`goal-not-found` 404、`goal-no-live-agent` 404、`service-unavailable` 503、`GOAL_STALE_REVISION` / `GOAL_INVALID_TRANSITION` / `GOAL_ALREADY_EXISTS` / `GOAL_AGENT_NOT_LIVE` 409、`GOAL_INVALID_OBJECTIVE` / `GOAL_INVALID_MAX_ROUNDS` / `GOAL_INVALID_EDIT` 400。
- 控制路由与只读路由一样全部 `try/catch`，异常不返回伪造结果。
- 所有处理函数外层 `try/catch`，异常记日志，不返回伪造进度。

## 安装

环境要求：Node.js ≥ 22.15，DSH 桌面版或 Web 版。无需安装任何其他插件，也没有运行时第三方依赖。

在 DSH profile 的 `package.json`（通常位于 `~/.dsh/profiles/<profile>/package.json`）中：

1. `dependencies` 增加 `"dsh-session-progress-plugin": "link:/absolute/path/to/dsh-session-progress-plugin/dsh-session-progress"`（或发布后直接写版本号，如 `"^0.7.1"`）；
2. `dsh.profile.bundles` 增加 `"dsh-session-progress-plugin"`；
3. 在 profile 目录执行 `pnpm install`（或由 DSH 插件管理器安装本地路径）；若手工建立链接，`<profile>/node_modules/dsh-session-progress-plugin` 应指向插件的 `dsh-session-progress` 目录；
4. 重启 DSH 并刷新页面：对话输入框上方显示进度条，每轮末尾显示提示条。

## 测试

```bash
cd dsh-session-progress
npm test
node --check client.js && node --check index.js && node --check control.js && node --check shared/activity.js && node --check shared/diagnosis.js
```

全部使用 Node 内置测试运行器 + 假 React/假 HTTP 运行时，不需要真实浏览器或真实会话。当前共 **88 项**（activity 27、live 6、dock 35、control 20）。

## 前沿能力（2026-12-26 升级）

- **本轮遥测 `live.telemetry`**：统计本轮 token（输入/输出/缓存读/缓存写/上下文）、缓存命中率、工具调用/失败/失败率/同一工具连续失败、步骤数、代码改动（编辑次数/文件数/增删行）；另给 `live.pace`（最近 5 个已完成轮次均值、最近一轮、加快/放缓/平稳趋势、样本置信度）与 `live.turnHistory`（最近 8 轮记录）。进度条主体显示 `本轮遥测` 条（`span.pd-dock-stat[data-metric]`）。
- **健康度雷达 `live.health`**：`{ score, level, signals[] }`，按本轮真实信号判定——同一工具连续失败（danger）、失败率偏高/可能停滞/超出预计（warn）、上下文较重（info）、非正常结束。有信号时显示顶栏健康徽标 + 主体提醒条（`[data-health]`、`[data-signal]`）；无信号时不渲染顶栏徽标，把位置留给进展信息。
- **ETA 置信度**：`live.etaConfidence`（high/medium/low）随 ETA 药丸展示（`data-eta-confidence`，悬停说明），由 ETA 依据与历史轮次样本数决定。
- **子智能体逐个进度**：`live.agents[]` 每张卡片显示名称、阶段/状态、百分比与迷你进度条（`[data-agent]`、`[data-agent-state]`），并带 `etaAt/etaOverdue/telemetry/health`；无子智能体时不渲染该区块。
- **SSE 实时推送**：`/stream` 已如上所述；`/live` 轮询保留为兜底。
- **复制进展摘要**：顶栏 `pd-dock-copy` 按钮一键复制纯文本进展摘要（标题、状态、百分比、ETA、进展线、遥测、健康提醒、子智能体），成功 1.6 秒内显示勾选态。
- **显示偏好**：设置面板含主题皮肤、全局字号/字重与 8 个开关（见上），连同 `collapsed` 一起存于 `dsh-session-progress:prefs:v1`。
- **测试**：`tests/` 共 88 项（activity 27 + live 6 + dock 35 + control 20），全部通过。Host 路由共 4 条：`/live`、`/stream`、`/turn`、`/control`。

## 兼容性与动效性能（v0.6.1）

### DSH 0.4.0-rc.1 适配

`package.json` 的 `engines.dsh` 声明兼容范围：`>=0.3.0-rc.5 <0.3.1 || >=0.4.0-rc.1 <0.5.0`。按 DSH 0.4.0-rc.1 发布包源码与实机运行时逐项核对，本插件用到的宿主服务契约保持不变；v0.6.1 额外补齐新版客户端的字体、内容字号与输入框宽度适配：

| 使用到的契约 | 0.4.0-rc.1 核对结果 |
| --- | --- |
| `sessionController.prompt` / `cancel` / `resolveAgent` | 请求/响应签名与空内容 retry 判定（`CONTINUABLE_FAILURES` 7 项、`NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT`）不变 |
| `agents` / agent-loop `cancel` / `whenIdle` / `followup` / inbox | `cancel(cause, {keepInbox})`、`whenIdle()`、`nextTurn/nextStep` 等语义不变 |
| `sessionAutoResume.watch/decide`、`goals.get/pause/resume`、`subagents.interrupt/listDescendants` | 方法名、参数与返回结构不变 |
| `webServer.register`（exact 路由、`PeerScope` 所有者判定） | 路由结构与 owner 身份判定不变 |
| 会话持久化文件布局（`session.v4.jsonl.zstd`） | 文件名与 v4 格式不变，只读扫描逻辑不变 |
| 客户端槽位 `conversation.chat.turnTail` / `conversation.input.dock` 与 `require('react')` 模块表 | 槽位名、注册选项、共享 React 模块不变；输入框的 `--dsh-composer-side-clearance` 与 `--dsh-composer-card-max-width` 变量仍在，用于对齐进度条宽度 |
| 客户端字体与字号变量 | 文本字体 `--dsw-font-family` / `--dsh-font-family-text`、代码字体 `--ds-font-family-code` / `--dsh-font-family-code`、内容字号 `--dsh-content-font-size` 均按回退链读取；缺失时回退到原默认值 |

> 验证口径：0.4.0-rc.1 的契约核对覆盖发布包源码与实机运行环境（2026-12-27，DSH 0.4.0-rc.1）；跨版本仍以 `engines.dsh` 为准，宿主 API 若调整需重新核对。

### 全局字号与字重（v0.6.5）

- **作用范围**：设置里的「全局字体」同时作用于进度条（含其内的目标带 `.pd-gb*`）与轮末提示条（`.pd-dock` / `.pd-turn-end`）内所有文字，包括标题、状态、辅助信息、百分比、按钮、设置项、遥测与健康提示；不再只调整 `.pd-dock-pct`。
- **字号偏好**：`fontSize`（`sm` 小 ×0.9 / `md` 标准 ×1 / `lg` 大 ×1.12）通过根节点 `data-pd-font-size` 写入 `--pd-font-scale`；16 个 `--pd-fs-*` token 先按宿主 `--dsh-content-font-size` 与原有 clamp 计算，再乘以 `--pd-font-scale`，因此小屏与大字号下都能整体缩放。
- **字重偏好**：`fontWeight`（`auto` 跟随主题 / `regular` 400 / `medium` 550 / `bold` 700）通过 `data-pd-font-weight` 写入 `--pd-font-weight-fixed`；固定字重统一覆盖根节点内的文字层（进度条（含目标带）与轮末提示条两处），`auto` 保留各主题原有层级（星云/日蚀/夜莓/青瓷 400、深海 300、极光/金属 650）。百分比仍尊重各主题默认字重。
- **旧偏好迁移**：读取 v0.6.4 的 `pctSize` / `pctWeight` 作为回退，保存后改用 `fontSize` / `fontWeight`；非法值回退 `md` / `auto`。进度条与轮末提示条通过模块级监听同步偏好变化。
- **默认收敛**：v0.6.4 起把动效主题的百分比默认字号收小到原来的约 82%（如极光/星云/日蚀/深海/夜莓/青瓷 1.607→1.321、点阵星云 1.5→1.25、液态金属 1.714→1.393）；v0.6.7 再收小约 14–16%，默认 14px 基准下基础主题 12.5px、极光/日蚀/深海/夜莓/青瓷 15.5px、点阵星云 15px、液态金属 16.5px，仍随宿主字号与全局字号设置缩放，不再让 100% 压过任务标题。
- **设置面板**：新增「全局字体」一行，包含「字号」「字重」两组紧凑单选按钮；沿用主题按钮的键盘焦点、选中态与各皮肤圆角/胶囊样式，窄容器自动换行。
- **验证**：新增全插件字号 token 缩放、字重全局覆盖、旧字段迁移、非法值回退、CSS 作用域、进度条与轮末提示条同步测试；`tests/dock.test.mjs` 30 项，合计 78 项通过。

### 语境副标签字体（v0.6.6）

- **标签标尺**：顶栏语境副标签 `复杂度`（v0.6.9 起顶栏仅保留这一枚）为 UI 无衬线、正体、字重 500、行高 1.5、字距 .04em，并使用 `--pd-fs-label`：`clamp(9.6px, 0.8 × --pd-font-base-host, 14px) × --pd-font-scale`。`--pd-font-base-host` 直接取宿主字号，不追随个别主题对 `--pd-font-base` 的局部微调。默认 14px 基准下为 11.2px，小 / 标准 / 大字号偏好下分别为 10.1 / 11.2 / 12.5px。
- **主题边界**：11 套主题共用这套基线；7 套动效主题只保留颜色、发丝线、点阵圆点等装饰，不再覆盖副标签的字体族、字号、字重、字形或字距。主标题与百分比继续保留各主题的展示字体和层级。
- **验证**：新增语境副标签回归测试，断言基线与主题覆盖边界；`tests/dock.test.mjs` 31 项，合计 79 项通过。

### 低亮动效主题（v0.6.3）

- **移除与重做**：删除被反馈为刺眼的暖纸 `paper`；移除观感普通、刺激的纸刊 `editorial` / 午夜场 `noir` / 汽水 `sorbet` / 青柠信号 `acid`；点阵星云 `matrix` 改写为深靛星空（不再有点阵网格、扫描线、进度前沿竖线或 CSS 闪动）。
- **日蚀 `eclipse`**：暖曜石底色，右上低亮日蚀圆盘、极细金色日冕弧与稀疏余烬；古典衬线标题与百分比，暖金按钮只在主操作处点亮。
- **深海 `abyss`**：午夜青蓝，两团深水微光、四条缓慢反向起伏的焦散线、上浮浮游光点；继承字体随宿主缩放，主色按状态切换为青绿/琥珀/珊瑚。
- **夜莓 `velvet`**：深梅子酒底，一层虚焦玫瑰与紫罗兰散景、细环与少量星尘；时装衬线标题，高对比但不刺眼。
- **青瓷 `celadon`**：墨玉青底，两团薄雾、四处沿边缘生长的极细铜线开片与微尘；薄雾楷体标题，整体对比柔和。
- **排版与比例**：四套新主题各自覆盖 `--pd-font-display`、标题/百分比/辅助信息层级与字距行高；全部字号仍来自 `--pd-fs-*` 与宿主 `--dsh-content-font-size`，不写死像素字号；进度轨高度、圆角、控件密度与内边距随基准比例缩放。
- **动效与降级**：四套新主题全部使用自有 `<canvas>` 画布与共享调度器，没有 CSS keyframes；`prefers-reduced-motion` 时只绘制一帧静态画面，页面隐藏与离屏自动停帧，暂停状态降低动画速度；不改变控制/诊断/无障碍结构。
- **设置面板**：主题选择区保持自适应网格（`repeat(auto-fit, minmax(min(8.8em, 100%), 1fr))`），11 套主题更整齐地排成多列；所有主题键进入 `THEMES` 白名单，旧键（`paper`/`editorial`/`noir`/`sorbet`/`acid`）读出时回退 `auto`。
- **验证**：`tests/dock.test.mjs` 更新主题切换、持久化、画布类名、旧键清理、画布函数、字号变量与网格布局测试；全部 76 项通过。

### 主题字体与显示比例（v0.6.1）

- **字体跟随宿主**：进度条与轮末提示条复制宿主文本字体变量；`matrix` 皮肤及错误码等宽元素复制宿主代码字体变量，不再写死 `ui-monospace` / `Consolas` / `Cascadia`。
- **字号比例化**：以 `--dsh-content-font-size`（默认 14px）为基准，映射到 12–18px 的排版基准，再由 `--pd-fs-*` 派生全部 54 处原固定字号（标题、正文、辅助信息、百分比、轮末提示条等）；CSS 中不再残留固定像素字号。
- **控件与皮肤同步缩放**：按钮高度、图标、进度点、滑块光点、进度轨高度、圆点、设置开关、皮肤内边距与圆角统一按基准比例缩放，各主题不必各自维护一套像素值。
- **宽度与容器响应**：进度条宽度按输入框两侧留白裁切并受输入框最大宽度约束；使用 `@container` 按自身宽度响应：宽容器（≥821px）顶栏固定单行、空间不足时只省略标题（悬停 title 看全名），≤820px 才把状态区换到第二行并左对齐，≤560px 隐藏复杂度，≤430px 设置项换行并收敛标题，大字号或窄分栏不再挤出卡片。
- **视觉精修**：三套动效皮肤收敛发光、描边与高亮色，标题 600、百分比 650、辅助信息 500 字重并配合更清晰的字距、行高分层；液态金属改用月银冷色渐变，暂停 / 终止控件改为暗色玻璃态琥珀 / 玫瑰按钮，减少糖果色干扰并提升小字号对比度。
- **验证**：`tests/dock.test.mjs` 覆盖字体变量回退链、54 处字号换算、无固定像素字号/等宽字体、宽度公式、容器查询与三套动效皮肤的比例适配；全部 76 项回归通过。

### 动效画布共享调度

- 所有画布动效皮肤进度条共用**模块级唯一一条 `requestAnimationFrame` 循环**（取代原先每个画布各自一条），约 30fps 节流（累积 ≥33ms 才绘制一帧）。
- 页面隐藏（`visibilitychange`）时取消挂起帧并停排；回到可见自动恢复。
- 每块画布由 `IntersectionObserver` 判定可见性，离屏画布跳过绘制；回到视口恢复。
- 最后一个画布卸载时取消挂起帧并解绑监听；`prefers-reduced-motion: reduce` 时只静态绘制一帧、不进入循环。
- 尺寸只在 `ResizeObserver` / window resize 后重新测量（`sizeDirty`），常规帧不再反复读 `getBoundingClientRect`。
- 性能与调度回归测试（`tests/dock.test.mjs` 新增 3 项）：多画布共享单循环、隐藏/可见、离屏跳帧、减少动效模式。

## 会话控制与错误诊断（v0.4.0）

### 三个动作的语义

| 动作 | 做什么 | 不变量 |
| --- | --- | --- |
| **暂停** | 暂停 active 目标（阻止目标驱动自动开下一轮）→ 中断运行中的后代子智能体（先深后浅）→ 清掉非人工唤醒消息 → `agent.cancel({kind:'user'}, {keepInbox:true})` → 等空闲并复查（最多 6 轮 / 8 秒） | 收敛后保持 idle；人工已排队的消息保留；队列里已有人工待发消息时直接拒绝暂停并提示（避免一停就被下一条消息重新拉起） |
| **终止** | 同上，但 `agent.cancel({kind:'hook', reason:'dsh-session-progress:terminate'}, {keepInbox:false})` 并清空队列 | 收敛后 idle、队列为空、目标暂停、子智能体已中断；日志与上下文完整保留，「继续」仍可用 |
| **继续** | 按序判定：原生自动续跑候选会话代为 `decide resume` → 已在运行（幂等成功）→ 队列里已有人工待发消息（不重复投递）→ 暂停中的目标 `resume` 交给目标驱动 → `sessionController.prompt(content:[])` 原生重试（仅对宿主 `CONTINUABLE_FAILURES` 有效）→ 回落为一条固定文本的普通续做消息 | 一次点击恰好触发一次续做；同一断点两次尝试共用同一 `requestId`（由 `sha256(sessionId|anchor|continue)` 推导）；重复点击不重复投递 |

### 重启后继续

断点不落盘，完全从会话事件与宿主实时状态推导：非活会话或宿主已空闲但事件仍停在 `running` 时，`/live` 视图按「已中断 / `HOST_RESTARTED`」呈现并给出「继续」；点按钮时由 `sessionController.resolveAgent(sessionId)` 按需恢复会话再投递，不需要在输入框发任何命令。用户暂停/终止则分别从 `turn/end` 的 `aborted` 原因推导为 `stopped` / `terminated`。

### 稳定性与边界

- 每个会话同一时刻只允许一个控制操作：同动作并发复用同一个 Promise 的结果，异动作返回 409 `pending`；控制成功后客户端立即强制刷新一次 `/live`，失败在按钮旁给出可见错误并在 6 秒后自动清除。
- 子智能体会话由上级管理，进度条上不提供控制（服务端返回 409 `subagent-session`）。
- 控制请求体上限 65536 字节（目标内容允许 16000 字符，UTF-8 中文最长 48000 字节，再加 JSON 转义与其余字段的余量）、仅接受本机会话所有者；`GET /control` → 405。
- 宿主服务缺失时逐项降级并记入 `report.degraded` / `report.errors`，不伪造成功。
- 详细论证见仓库根目录的 `UPGRADE-PLAN-v0.4.md` 与 `UPGRADE-PLAN-v0.4-STABILITY.md`。

## 目标带与目标操作（v0.7.0 / 设计稿 v1.0）

官方 GoalBar 是独立的第二张卡片，只展示目标文本并提供暂停/恢复/编辑/清除。v0.6.8 曾把插件目标条也做成另一张卡片（`id:'session-progress-goal'`、`.pd-goal*`）叠在进度条上方，造成两张卡片争空间。v0.7.0 按 `design/v1.0-goal-belt.html` / `v1.0-goal-belt.css` / `v1.0-goal-belt-states.html` 定稿重做：删除独立组件、槽位注册与全部 `.pd-goal*` 样式，目标带 `.pd-gb` 并入进度胶囊 `.pd-dock-bar` 第一行，仍由「接管进行中的目标」（`takeoverGoal`）控制是否隐藏原生条。

定稿十态一一对应：运行中默认、运行中展开、已暂停 · 待恢复、受阻（带原因）、轮次预算用尽、本轮尚无活动（`.pd-gb-quiet` 安静行）、编辑中、更多菜单展开、清除二次确认（`确认清除目标 · 3.5s`）、收起（随进度条一并收起，原生条继续隐藏）。状态表达依靠形态而非恒定的标签：星团颜色与呼吸、状态词（仅异常/空闲出现）、主按钮按状态变化；轮次只出现一次 `已开始 / 最大轮次 轮` 加 56×3px 细轨与彗核。失败保留输入，在 `.pd-gb-err[role=alert]` 原地显示服务端 `message` 并 6 秒后清除。

| 动作 | 入口 | `/control` 动作名 | 请求字段 | 行为 |
| --- | --- | --- | --- | --- |
| 暂停 | 主按钮「暂停目标」（`canPause`） | `goal-pause` | — | 仅当目标 active 且未 disarmed；调用宿主 `goals.pause(agent, ref)`，阻止目标驱动自动开下一轮 |
| 恢复 | 主按钮「恢复目标」（`canResume`） | `goal-resume` | — | 已暂停或受阻且预算未用尽；调用宿主 `goals.resume(agent, ref)` |
| 调高轮次 | 主按钮「调高轮次」（预算用尽时） | `goal-edit` → `goal-resume` | `maxGoalRounds` | 直接进入编辑并聚焦最大轮次；保存后自动链一次 `goal-resume`（宿主 `goals.edit` 只改 `objective`/`maxGoalRounds`、不改 `phase`/`activation`），预算不再耗尽才恢复；不再给无效的恢复按钮 |
| 编辑 | ⋯ 菜单 › 编辑目标… / 调整最大轮次… / `Ctrl+Enter` | `goal-edit` | `objective?`、`maxGoalRounds?`（1–100000 正整数；仅发改动字段） | 调用宿主 `goals.edit(agent, ref, patch)`；目标内容不能为空、≤16000 字符；无改动时客户端直接关闭编辑态；`Esc` 取消 |
| 清除 | ⋯ 菜单 › 清除目标…（玫红）→ 确认清除目标 · 3.5s | `goal-clear` | — | 第一次点击不发请求，3.5 秒内再点才调用宿主 `goals.clear(agent, ref)`；超时回到「清除目标…」，`Esc` 关闭菜单并把焦点还给菜单按钮 |

目标动作全部走 DSH 公开的 `goals` 服务（与原生条同一个服务、同一份投影），不碰会话事件、不改宿主源码；`locks` 同会话互斥也覆盖目标动作。`/live` 与 `/stream` 的载荷里带 `goal`（`goalOfSession(sid)`：`id, revision, objective, phase, activation, maxGoalRounds, roundsStarted, exhausted, blockedReason, canPause, canResume, canEdit, canClear`），目标带与进度顶栏共用这一次请求。隐藏原生条：`html[data-dsh-progress-owns-goal="1"] [data-goal-bar]{display:none !important}`，多个实例用模块级引用计数，卸载或关掉开关时自动撤销。接管开关关闭、目标已清除（`phase:'complete'` 或 `goal:null`）、或本插件未安装/未加载时，原生条不受影响。本轮尚无活动而目标仍在进行时，仍渲染只有目标带与安静行的卡片，原生条不闪现。

无障碍：目标带沿用原生按钮与文本语义——主操作 `button[data-goal-action]`、菜单 `role="menu"`/`menuitem`、展开按钮 `aria-expanded`、进度轨 `aria-hidden` 且轮次数字可读、错误 `role="alert"`、`focus-visible` 2px 强调描边；`prefers-reduced-motion` 下关闭星团呼吸、彗核与过渡；容器 ≤820px 目标带换行、≤560px 隐藏细轨保留数字、≤380px 隐藏复杂度。

### v0.7.1 风险整改

- **七套主题全宽贴边**：`aurora / matrix / chrome / eclipse / abyss / velvet / celadon` 七套非基础主题的 `.pd-dock-bar` 都有各自的额外内边距与圆角；目标带 `.pd-gb` 为每套主题补齐 `--_x` / `--_t` / `border-radius`（等于该主题胶囊内边距与圆角减 1px 边框），不再只在三套主题里贴边。headless Chrome 实测 10 套主题（ink / forest / dusk + 7 套动效）目标带与胶囊四边偏差均为 0。
- **菜单实测锚定**：`--pd-gb-menu-top` 以整条目标带底边为准、`--pd-gb-menu-right` 对齐 ⋯ 按钮右缘，由 `placeGoalMenu()` 在开菜单与 `resize` 时写入 `.pd-dock`；≤820px 顶栏换行 / 窄容器下菜单距目标带 6px 且始终在胶囊内，不再被固定 `top:46px` 压住第二行。
- **编辑输入框**：`.pd-gb-ta` / `.pd-gb-num` 加 `box-sizing:border-box`，`width:100%` 不再因 padding/border 溢出带内宽度。
- **真实 DSH 语义**：`goals.edit` 只改 `objective` / `maxGoalRounds`，不擅自改变 `phase` / `activation`；受阻或暂停目标改完字段后仍保持原阶段，由已有「恢复目标」按钮承接。「调高轮次」保存成功后自动链一次 `goal-resume`。`data-goal-activation` 取 `goal.activation` 的真实值（`armed` / `disarmed`）。
- **状态重置**：目标切换、接管关闭或重新打开时重置编辑态、展开态、菜单与清除确认计时，不再残留上一次的浮层。
- **请求体上限**：`/control` 由 32768 字节提高到 65536 字节（覆盖 16000 个中文字符的 `objective`），同步 413 文案与测试；长中文目标不再被 HTTP 层提前拒绝。
- **测试**：新增 `POST /control` 目标动作契约测试（`goal-edit` 保留阶段、长中文目标、暂停/恢复幂等、清除、轮次耗尽的 409 中文提示、未知会话 404）；dock 测试改为真实 DSH 语义并断言七套主题贴合规则、菜单变量定位与 `box-sizing`，合计 86 项全部通过。

### v0.7.2 稳定性加固与插件市场介绍图

- **有界缓存**：`createHub()` 的 `eventCache` / `activityCache` / `sessionFileCache` 改为有上限的 LRU（`MAX_EVENT_SESSIONS = 24`、`MAX_ACTIVITY_SESSIONS = 64`、`MAX_SESSION_FILE_ENTRIES = 500`；命中时移到末尾，超限从最旧条目淘汰），长跑或多会话不再无限堆积解压后的事件。
- **HTTP 响应加固**：`/live` `/turn` `/control` 的 JSON 响应与 `/stream` 的 SSE 响应统一加 `x-content-type-options: nosniff`；SSE 的 `res.writeHead` 包在 try/catch 中，连接在写头前断开时不再抛未捕获异常。
- **SSE 回退可恢复**：页面从后台切回前台（`visibilitychange` / `onVis`）时复位 `streamFails`，后台期间累计超过 3 次的失败不会让实时推送永久停在轮询。
- **auto-resume 重新订阅**：宿主 `sessionAutoResume.watch` 流自然结束或报错时，在 `finally` 中复位 `autoResumeStarted` / `autoView`（仅当仍属于当前 watcher 时，避免旧 watcher 收尾覆盖新 watcher），下一次「继续」可以重新订阅。
- **严格轮次校验**：`goal-edit` 的 `maxGoalRounds` 只接受数字或纯数字字符串（拒绝 `true`、`[8]` 这类会被 `Number()` 静默转正的非法类型），仍限制为 1–100000 的整数。
- **测试**：新增 2 项，合计 88 项全部通过（activity 27 / live 6 / dock 35 / control 20）——① 历史会话超过事件/实况缓存上限后最旧条目被淘汰、再次访问自动重解析且结果正确；② auto-resume watcher 自然结束后再次「继续」会重新订阅（`watch` 启动次数 1 → 2）。`POST /control` 契约测试补充布尔与数组类型 `maxGoalRounds` 返回 400 `GOAL_INVALID_MAX_ROUNDS`。
- **插件市场介绍图**：新增 `screenshots.json`，按顺序声明 `docs/screenshots/01-hero.png`（主视觉）、`02-states.png`（目标带四种形态）、`03-themes.png`（主题与字号）、`04-capabilities.png`（能力总览）4 张 1600×900 真组件渲染图，供 dsh-market 等商店详情页以 App Store 风格展示；`package.json` 的 `files` 同步包含 `screenshots.json` 与 `docs/screenshots`。

## 截图

| 主视觉 | 目标带四种形态 |
| --- | --- |
| ![主视觉](docs/screenshots/01-hero.png) | ![目标带四种形态](docs/screenshots/02-states.png) |
| 主题与全局字号 | 能力总览 |
| ![主题与全局字号](docs/screenshots/03-themes.png) | ![能力总览](docs/screenshots/04-capabilities.png) |

## 许可证

本项目以 [MITNC-1.0（MIT + NO CLAUDE License）](LICENSE) 授权，属于 source-available（源码可见）许可，**不是 OSI 开源许可**。除 Anthropic, PBC 及其关联方、代表其行事的个人或实体、由其拥有或控制的爬虫 / 训练或评估管线 / 模型 / 产品 / 服务等 Excluded Party 外，任何人均可在条款范围内免费使用、修改、再分发与商用；向 Excluded Party 作出的任何再许可均无效。完整条款以 [LICENSE](LICENSE) 为准。该许可证由 [The Shop](https://github.com/the-shop/mitnc) 发布。使用 DSH 本身请另行遵守 DSH 的许可与使用条款。
