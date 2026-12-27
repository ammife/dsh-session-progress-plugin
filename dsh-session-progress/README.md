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
| 界面不合口味或与原生面板重复 | 点标题/箭头**收成单行**；**可逆接管原生任务清单**；**8 套主题**（5 套静态配色 + 3 套动效皮肤：极光流 `aurora` / 点阵星云 `matrix` / 液态金属 `chrome`）与 **7 个显示开关**（ETA、复杂度、节点时间、子智能体、遥测、健康信号、接管任务清单） |

**附带内容**：一个 Cordis Host 服务（`sessionProgress`）与 4 条本机路由（只读的 `/live`、`/turn`、`/stream`，SSE 失败自动回退轮询；控制用的 `POST /control`）、零依赖的事件解析与推算引擎、纯函数错误诊断层、会话控制层、对话页客户端（进度条 + 轮末提示条）、插件图标、bundle 注册补丁、74 项单测与 CI 配置。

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
- **进度条可收缩**：点顶部标题摘要或右侧小箭头（`aria-label` 在「收起进度条」与「展开进度详情」之间切换，`aria-expanded` 同步）收成一条紧凑单行摘要：只保留状态徽标、任务标题、状态、明细（待办/阶段/轮次）、百分比、设置与展开按钮；进度轨、进展线卡片、脚注、依据徽标、复杂度、子智能体与 ETA 隐藏。再点恢复。收起状态存于偏好 `collapsed`。收起时点齿轮会先展开再打开设置。
- **接管原生任务清单（可逆、默认开）**：当进度条确实可见时，组件在 `html` 上打 `data-dsh-progress-owns-todos="1"`，自有样式表里一条规则据此隐藏 DSH 自带的 todo 面板（`[data-testid="todo-panel"]`），由我们的进展线呈现同一份待办；不删改宿主节点与 React 树。进度条隐藏、组件卸载、插件停用/卸载、或用户关掉「接管任务清单」时，标记与规则立即撤销，原生面板自动恢复。未安装本插件时原生面板不受任何影响。多个进度条实例通过模块级引用计数管理该标记。
- **已用时长与预计完成时刻（ETA）**：只在运行中给出 `etaMs / etaText / etaAt / etaBasis / etaBasisLabel / etaOverdue`，依据优先级 `plan`（计划逐节点推算）→ `history`（最近 5 个已完成轮次平均用时）→ `stage`（阶段经验值 × 任务复杂度倍率）；超过估算标记 `etaOverdue=true`，结束后只保留本轮实际用时。
- **任务复杂度识别** `live.complexity = { key, label, multiplier, score, factors }`：`light 轻量 ×0.7` / `moderate 中等 ×1` / `complex 复杂 ×1.35` / `heavy 重型 ×1.75`；评分只使用本轮可观测信号（计划工程量、代码改动量、委派数量、需求措辞），`factors` 写明依据。复杂度不改变真实进度百分比，只用于阶段粗估兜底与提示。
- **子智能体逐个进度**：`/live` 走 `liveWithAgents`——增量扫描会话日志头（`origin:"subagent"` + `parentSession`，`subagent/descriptor.label` 作角色名），只纳入本轮开始至结束/现在创建的直接子会话，汇总 `live.agents[]` 与 `live.agentTotal / agentActive`，并重算复杂度；运行中的子智能体剩余用时之和并入父会话 ETA，结束后只保留在列表中。索引按工作区增量、8 秒节流、只解压日志头前 48KB、每批并发 ≤ 8。
- **主题与显示设置**：齿轮按钮在进度条卡片内部展开设置面板（非浮层）。8 套主题：`auto` 跟随 DSH（默认，只取宿主语义变量）/ `ink` 墨蓝 / `paper` 暖纸 / `forest` 松林 / `dusk` 暮霞，以及三套**独立动效皮肤**（各有特色、可单独切换，不改控制/诊断/无障碍结构）：**`aurora` 极光流**——旋转极光边框、进度轨流动光带、`<canvas>` 实时渲染极光幕布（多层光带 + 星点，2D Canvas 零依赖）；**`matrix` 点阵星云**——进度轨点阵闪耀、`<canvas>` 实时点阵星云（发光格点 + 扫描波 + 数据雨，暗色发光 / 浅色点彩自动适配）；**`chrome` 液态金属**——金属扫光边框、标题与进度填充的流光渐变，纯 CSS 零画布。画布 `aria-hidden="true"`，`prefers-reduced-motion` 下停用画布与装饰动画；画布由 `requestAnimationFrame` 驱动，卸载时取消。通过根节点 `data-pd-theme` 切换自有 CSS 变量。显示开关（`PREF_TOGGLES`）7 个：预计完成时刻 `showEta`、任务复杂度 `showComplexity`、节点时间 `showNodeTimes`、子智能体 `showAgents`、本轮遥测 `showTelemetry`、健康信号 `showHealth`、接管任务清单 `takeover`。偏好存 `localStorage` 的 `dsh-session-progress:prefs:v1`：`{ theme, showEta, showComplexity, showNodeTimes, showAgents, showTelemetry, showHealth, takeover, collapsed }`，默认 `auto`、各开关 `true`、`collapsed:false`；`theme` 只接受 `THEMES` 白名单内取值，读取失败回退默认值。样式与 id 全部限定在自有 `pd-dock*` / `pd-turn-end*` 类名内。
- **每轮结束提示条**（`conversation.chat.turnTail` 槽位）：对话流每轮末尾显示 本轮任务结束 / 已交付 / 出错 / 已中断 / 输出截断，带轮次号、用时、工具调用次数、待办完成度、产物数与错误摘要；出错/中止时展示诊断（错误码、原因、结论、结论徽标），并在可继续时提供「继续 / 重试并继续」按钮；数据来自 `/turn?sessionId=…&turn=N`，只算到该轮结束。

## 结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 入口：`ctx.provide('sessionProgress', api)`；`ctx.inject(['webServer'])` 注册 `/live`、`/turn`、`/stream`、`POST /control`。读取活会话内存快照，否则解压磁盘 `~/.dsh/sessions/*/<id>/session.v4.jsonl.zstd` 并按 mtime+size 缓存；宿主控制面存在而会话已空闲时，把遗留的 `running` 视图按重启中断呈现。 |
| `control.js` | 会话控制层：`createControl(ctx, hub)` 提供 `describe(sessionId, live, currentState)` 与 `handle(sessionId, action)`，实现暂停 / 终止 / 继续的收敛算法、同会话互斥锁、能力判定与错误映射。 |
| `shared/diagnosis.js` | 纯函数错误诊断层：`buildDiagnosis`、`asRestartInterrupted`、`CONTINUABLE_FAILURE_CODES`、`TERMINATE_MARKER`。 |
| `shared/activity.js` | 纯函数、零依赖：`summarizeActivity(events,{now})`、`deriveTiming`、`assessHealth`、`withTiming`、`assessSummaryComplexity`、`COMPLEXITY_LEVELS`、`eventsUpToTurn`、`normalizeTurnEnd`、`todoWorkloadWeight`、`measureCodeEdit`、`STAGE_TYPICAL_MS`、`TODO_ITEM_TYPICAL_MS`、`LINE_KINDS = { PLAN, ADHOC }`、`formatDurationMs`、`formatClockTime` 等。 |
| `client.js` | Web 客户端：`window.__ModuleLoader__.load({ id:'dsh-session-progress-plugin', factory })`；注册 `conversation.input.dock`（进度条 + 暂停/终止/继续按钮 + 诊断块）与 `conversation.chat.turnTail`（轮末提示条 + 继续按钮）；样式内嵌在 `var CSS` 模板中。 |
| `cordis.patch.yml` | Bundle 注册补丁（`id: dsh-session-progress`、`name: 'dsh-session-progress-plugin'`）。 |
| `tests/activity.test.mjs` | 纯函数实况解析、状态机、待办加权/陈旧、自适应进展线、逐节点 ETA、复杂度、遥测与健康度测试。 |
| `tests/live.test.mjs` | Host 服务 API 与 `/live`、`/turn`、`/stream`、`/control` 路由注册测试。 |
| `tests/dock.test.mjs` | 进度条渲染与自动显隐、收缩、长清单折叠、接管原生任务清单、主题设置、并发限制、轮末提示条，以及控制按钮、诊断块、控制失败提示测试（假 React 运行时）。 |
| `tests/control.test.mjs` | 暂停/终止/继续、参数与权限校验、并发互斥、能力判定、重启中断呈现测试（假宿主服务）。 |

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

- `GET /plugins/dsh-session-progress/live?sessionId=<id>` → `{ ok, sessionId, title, live, control }`；`live` 为 `liveWithAgents` 结果（含 `diagnosis`），`control` 为能力判定 `{ available, canPause, canTerminate, canContinue, pendingHuman, ... }`。缺 `sessionId` → 400；非 GET → 405。
- `GET /plugins/dsh-session-progress/turn?sessionId=<id>&turn=<N>` → `{ ok, sessionId, turn, found, summary, control }`；`turn` 为正整数，找不到 → `found:false, summary:null`；参数非法 → 400；非 GET → 405。
- `GET /plugins/dsh-session-progress/stream?sessionId=<id>` → `text/event-stream`：`retry: 3000`、`hello`，连接后立即推送一份 `live`，之后内容变化或每 10 秒心跳推送 `event: live`；断开时清理定时器。`event: live` 的载荷同样包含 `control`。客户端优先使用 `EventSource`，不可用或失败时自动回退 `/live` 2 秒轮询（最多重试 3 次，页面隐藏断开、可见重连）。
- `POST /plugins/dsh-session-progress/control`，请求体 `{ "sessionId": "<id>", "action": "pause" | "terminate" | "continue" }` → `{ ok, action, state, via, report }`；成功 200。仅接受本机会话所有者（`peer.principal.kind` 为空或 `owner`，否则 403 `forbidden`）；非 POST → 405；会话 ID 为空或动作非法 → 400 `bad-request`；请求体非 JSON → 400 `bad-json`；超过 4096 字节 → 413 `body-too-large`；子智能体会话 → 409 `subagent-session`；会话未运行/未找到 → 404 `session-not-running` 或 `session/not-found`；同会话已有其它控制动作在进行 → 409 `pending`（同动作复用同一结果）；暂停时队列里已有人工待发消息 → 409 `queue-not-empty`（提示等它发完或改用终止）；继续失败 → 409 `session/agent-busy` 等并带 `message`。
- 控制路由与只读路由一样全部 `try/catch`，异常不返回伪造结果。
- 所有处理函数外层 `try/catch`，异常记日志，不返回伪造进度。

## 安装

环境要求：Node.js ≥ 22.15，DSH 桌面版或 Web 版。无需安装任何其他插件，也没有运行时第三方依赖。

在 DSH profile 的 `package.json`（通常位于 `~/.dsh/profiles/<profile>/package.json`）中：

1. `dependencies` 增加 `"dsh-session-progress-plugin": "link:/absolute/path/to/dsh-session-progress-plugin/dsh-session-progress"`（或发布后直接写版本号，如 `"^0.6.0"`）；
2. `dsh.profile.bundles` 增加 `"dsh-session-progress-plugin"`；
3. 在 profile 目录执行 `pnpm install`（或由 DSH 插件管理器安装本地路径）；若手工建立链接，`<profile>/node_modules/dsh-session-progress-plugin` 应指向插件的 `dsh-session-progress` 目录；
4. 重启 DSH 并刷新页面：对话输入框上方显示进度条，每轮末尾显示提示条。

## 测试

```bash
cd dsh-session-progress
npm test
node --check client.js && node --check index.js && node --check control.js && node --check shared/activity.js && node --check shared/diagnosis.js
```

全部使用 Node 内置测试运行器 + 假 React/假 HTTP 运行时，不需要真实浏览器或真实会话。当前共 **74 项**（activity 27、live 5、dock 26、control 16）。

## 前沿能力（2026-12-26 升级）

- **本轮遥测 `live.telemetry`**：统计本轮 token（输入/输出/缓存读/缓存写/上下文）、缓存命中率、工具调用/失败/失败率/同一工具连续失败、步骤数、代码改动（编辑次数/文件数/增删行）；另给 `live.pace`（最近 5 个已完成轮次均值、最近一轮、加快/放缓/平稳趋势、样本置信度）与 `live.turnHistory`（最近 8 轮记录）。进度条主体显示 `本轮遥测` 条（`span.pd-dock-stat[data-metric]`）。
- **健康度雷达 `live.health`**：`{ score, level, signals[] }`，按本轮真实信号判定——同一工具连续失败（danger）、失败率偏高/可能停滞/超出预计（warn）、上下文较重（info）、非正常结束。顶栏健康徽标 + 主体提醒条（`[data-health]`、`[data-signal]`）；无信号显示「状态良好」。
- **ETA 置信度**：`live.etaConfidence`（high/medium/low）随 ETA 药丸展示（`data-eta-confidence`，悬停说明），由 ETA 依据与历史轮次样本数决定。
- **子智能体逐个进度**：`live.agents[]` 每张卡片显示名称、阶段/状态、百分比与迷你进度条（`[data-agent]`、`[data-agent-state]`），并带 `etaAt/etaOverdue/telemetry/health`；无子智能体时不渲染该区块。
- **SSE 实时推送**：`/stream` 已如上所述；`/live` 轮询保留为兜底。
- **复制进展摘要**：顶栏 `pd-dock-copy` 按钮一键复制纯文本进展摘要（标题、状态、百分比、ETA、进展线、遥测、健康提醒、子智能体），成功 1.6 秒内显示勾选态。
- **显示偏好**：设置面板含主题皮肤与 7 个开关（见上），连同 `collapsed` 一起存于 `dsh-session-progress:prefs:v1`。
- **测试**：`tests/` 共 74 项（activity 27 + live 5 + dock 26 + control 16），全部通过。Host 路由共 4 条：`/live`、`/stream`、`/turn`、`/control`。

## 兼容性与动效性能（v0.6.0）

### DSH 0.4.0-rc.1 适配

`package.json` 的 `engines.dsh` 声明兼容范围：`>=0.3.0-rc.5 <0.3.1 || >=0.4.0-rc.1 <0.5.0`。按 DSH 0.4.0-rc.1 发布包源码逐项核对，本插件用到的宿主契约全部保持不变，因此**离线调用无需改动**：

| 使用到的契约 | 0.4.0-rc.1 核对结果 |
| --- | --- |
| `sessionController.prompt` / `cancel` / `resolveAgent` | 请求/响应签名与空内容 retry 判定（`CONTINUABLE_FAILURES` 7 项、`NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT`）不变 |
| `agents` / agent-loop `cancel` / `whenIdle` / `followup` / inbox | `cancel(cause, {keepInbox})`、`whenIdle()`、`nextTurn/nextStep` 等语义不变 |
| `sessionAutoResume.watch/decide`、`goals.get/pause/resume`、`subagents.interrupt/listDescendants` | 方法名、参数与返回结构不变 |
| `webServer.register`（exact 路由、`PeerScope` 所有者判定） | 路由结构与 owner 身份判定不变 |
| 会话持久化文件布局（`session.v4.jsonl.zstd`） | 文件名与 v4 格式不变，只读扫描逻辑不变 |
| 客户端槽位 `conversation.chat.turnTail` / `conversation.input.dock` 与 `require('react')` 模块表 | 槽位名、注册选项、共享 React 模块不变；用到的 3 个 `--dsh-composer-*` CSS 变量仍存在 |

> 验证口径：0.4.0-rc.1 为**发布包源码级契约核对**，实机复核需等桌面端升级到该版本后再做；当前实机运行版本为 0.3.0-rc.5。

### 动效画布共享调度

- 所有「极光流 / 点阵星云」进度条共用**模块级唯一一条 `requestAnimationFrame` 循环**（取代原先每个画布各自一条），约 30fps 节流（累积 ≥33ms 才绘制一帧）。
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
- 控制请求体上限 4096 字节、仅接受本机会话所有者；`GET /control` → 405。
- 宿主服务缺失时逐项降级并记入 `report.degraded` / `report.errors`，不伪造成功。
- 详细论证见仓库根目录的 `UPGRADE-PLAN-v0.4.md` 与 `UPGRADE-PLAN-v0.4-STABILITY.md`。

## 许可证

本项目以 [MITNC-1.0（MIT + NO CLAUDE License）](LICENSE) 授权，属于 source-available（源码可见）许可，**不是 OSI 开源许可**。除 Anthropic, PBC 及其关联方、代表其行事的个人或实体、由其拥有或控制的爬虫 / 训练或评估管线 / 模型 / 产品 / 服务等 Excluded Party 外，任何人均可在条款范围内免费使用、修改、再分发与商用；向 Excluded Party 作出的任何再许可均无效。完整条款以 [LICENSE](LICENSE) 为准。该许可证由 [The Shop](https://github.com/the-shop/mitnc) 发布。使用 DSH 本身请另行遵守 DSH 的许可与使用条款。
