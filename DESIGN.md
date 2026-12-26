# DSH 会话进度插件 · 详细设计说明

> 对应仓库内源码目录 `dsh-session-progress/`（包名 `dsh-session-progress-plugin`）。本文说明**为什么这样设计、数据从哪来、每一步怎么算、怎样保证不干扰 DSH**。具体实现以源码为准。

## 1. 目标与边界

要解决三件事：

1. **真实进度**：对话页每一条真实会话（不管有没有指定工作区、有没有正式计划）都能看到「这一轮推进到哪了、大概何时结束」；
2. **按任务自适应**：有计划的轮次按待办逐项精确估算；没有计划的轮次只画两点线，不硬套工程阶段；
3. **结束提示**：每一轮结束都在对话流末尾给出一条明确提示（结束 / 已交付 / 出错 / 已中断 / 输出截断）。

明确不做：不建任务桶、不写看板、不做交付闸门判断、不记录或外传会话内容、不依赖其他插件。**「进度百分比」是实况识别结果，不等于交付验收通过。**

## 2. 总体架构

```
真实 DSH 会话事件（活会话 snapshotEvents()，或磁盘 session.v4.jsonl.zstd）
        │
        ▼
┌────────────────────── dsh-session-progress（Host，index.js）──────────────────────┐
│  hub：读事件（缓存）→ summarizeActivity（纯函数）→ liveWithAgents（合并子智能体/复杂度）      │
│  HTTP：GET /plugins/dsh-session-progress/live?sessionId=…                                  │
│        GET .../stream?sessionId=…（SSE）   GET .../turn?sessionId=…&turn=N                 │
│  ctx.provide('sessionProgress', api)                                                       │
└────────────────────────────────────────────────────────────────────────────────────────────┘
        │ 同源 HTTP / EventSource
        ▼
浏览器（DSH Web / Desktop 客户端）
  client.js ──► 槽位 conversation.input.dock（进度条）
            ──► 槽位 conversation.chat.turnTail（轮末提示条）
```

单插件、单向数据流：Host 只读会话事件并计算，浏览器只读进度与展示；**不接收任何任务看板数据，不向任何看板写入**。

## 3. 设计原则与约束

- **零外部依赖、无构建步骤**：Host 只用 Node 内置模块（`fs`、`path`、`os`、`zlib` 的 zstd 解压等）；浏览器端是宿主提供的 `window.__ModuleLoader__.load` + 原生 React，`client.js` 是自包含工厂函数，CSS 内嵌在 `var CSS` 模板中，不需要打包器。
- **纯函数核心**：`shared/activity.js` 不做 I/O，输入事件数组/时间，输出摘要与派生量，可被 Host 与测试复用。
- **只读 + 最小写入面**：只读会话日志，不写任何文件；不修改会话事件；只把界面显示偏好写入浏览器 `localStorage`（键 `dsh-session-progress:prefs:v1`）。
- **副作用可回收**：路由、槽位注册、样式节点、定时器、SSE 连接、全局 `html` 属性标记都挂在 `ctx.effect` / 返回清理函数 / `useEffect` cleanup 上。
- **失败隔离**：Host 路由处理与客户端注册/样式注入全部 `try/catch` + 日志；客户端 `fetch` 失败不抛错、不显示假数据。
- **不遮挡、最小宿主影响**：只通过宿主公开槽位注入流内组件，不创建 `position:fixed` 浮层；设置面板在卡片内部展开。唯一一处对宿主界面的体感影响是「接管原生任务清单」——用可逆的 `html` 数据属性 + 自有样式规则隐藏原生 todo 面板，开关关闭/组件隐藏/卸载即恢复。
- **向后兼容**：API 字段只增不减；客户端对旧服务端缺 `line` / `etaText` / `complexity` / `telemetry` / `health` 的情况有兜底。

## 4. 数据来源：真实会话事件流

### 4.1 读取路径与缓存

- **活会话优先**：`ctx.get('sessions').get(id).snapshotEvents()` 直接取内存事件。
- **磁盘兜底**：`~/.dsh/sessions/<工作区目录>/<id>/session.v4.jsonl.zstd`，用 Node zstd 解压后逐行解析 JSON；按文件 `mtime + size` 缓存，文件没变不重复解压。
- **ID 安全**：只接受白名单字符的 `sessionId`，只在会话根目录下枚举目录名精确匹配，不拼接任意路径。
- **不阻塞热点**：历史任务预热分批（每批 20 个、`30ms unref` 定时切片）；子智能体索引按工作区增量、8 秒节流、只解压日志头（前 48KB）、每批并发 ≤ 8。
- **工作区无关**：进度只依赖会话事件，会话在哪个工作区不影响识别。

### 4.2 用到的关键事件

| 事件 | 用途 |
| --- | --- |
| `session` | 会话头：`createdAt`、`cwd`、`parentSession`、`origin:"subagent"` |
| `user/message` | 本轮用户文本（`lastUserText`）、是否已有真实活动 |
| `turn/start` | 轮次号 `turnNo`、开始时间（本轮边界） |
| `turn/end` | 结束原因、结束时间、本轮用时 |
| `step/start` | 步骤计数 |
| `assistant/attempt`、`assistant/message` | 最后回复摘要；token 用量（`usage`） |
| `tool/call` | 工具名 + 参数：证据分类、代码增删行与文件统计、工具次数、遥测 |
| `tool/result` | 工具失败统计（`isError`） |
| `todo/write` | 待办清单（content / status：`pending` / `in_progress` / `completed`），按 content 合并多次写入 |
| `deliverables/presented` | 本轮交付物数，用于「已交付」判定 |
| `subagent/descriptor` | 子智能体角色标签（`label`） |
| `session/title` | 会话标题 |

`todo/write`、`deliverables/presented` 等属可选增强：缺失只影响待办进度与交付判定，识别退回证据阶段基数。

### 4.3 本轮边界与轮次快照

- 本轮 = 最后一次 `turn/start` 起（含）到会话末尾的事件；上一轮的工具调用、计划、证据不累计。
- `eventsUpToTurn(events, turnNo)` 截取到第 N 轮 `turn/end`（找不到该轮返回空/`found:false`），供轮末提示条与 `/turn` 查询历史任意一轮的结束快照。

## 5. 进度模型（本轮实况）

### 5.1 证据识别

分类本轮工具调用：

- **计划**：计划类工具、`todo/write` 事件；
- **代码**：写/改文件工具（`write`、`edit`、`apply_patch`、批量写文件等）与代码修改命令；`measureCodeEdit` 统计改动（`write` 记 content 行；`edit` 记 `new_string` 行新增 / `old_string` 行移除；`apply_patch` 按 `*** Update/Add/Delete File` 分文件统计 `+`/`-` 行），得到本轮 `code = { edits, files, linesAdded, linesRemoved }`；
- **测试**：命令类工具执行测试命令（如 `node --test`、`npm test`、`pytest` 等）；
- **审查**：评审 / 审计 / 安全类工具；
- **发布/提交**：提交、发布、部署类工具与命令（`git commit`、merge、tag、push、release、deploy、publish 等）。

这些证据决定当前 `phase`（六阶段之一）与阶段基数。

### 5.2 六阶段生命周期（软件工程实际过程命名）

| key | 阶段名 | 进入条件（证据） | base | next | 运行中阶段文案 |
| --- | --- | --- | --- | --- | --- |
| `understanding` | 需求分析 | 有用户消息/回合，尚未见计划与代码 | 10 | 20 | 需求分析中 |
| `planning` | 方案设计 | 有计划 / 待办 / 任务拆解 | 20 | 40 | 方案设计中 |
| `coding` | 编码实现 | 有代码改动 | 40 | 64 | 编码实现中 |
| `testing` | 测试验证 | 运行了测试 / 校验命令 | 64 | 80 | 测试验证中 |
| `reviewing` | 代码审查 | 有审查 / 评审 / 安全审计 | 80 | 90 | 代码审查中 |
| `delivering` | 发布交付 | 有提交 / 发布 / 交付物 | 90 | 100 | 发布交付中 |

阶段是「证据到了哪一步」的识别，不是交付闸门；`stages / phaseIndex / phaseCount` 随摘要输出。

### 5.3 状态机

`STATE_LABELS`：`running 进行中` / `ended 本轮结束` / `delivered 本轮已交付` / `failed 本轮失败` / `interrupted 已中断` / `truncated 本轮输出被截断` / `empty 暂无活动`。

- 没有本轮事件 → `empty`；
- 有 `turn/start` 无 `turn/end` → `running`；
- `turn/end.reason.kind === 'completed'`：本轮识别到发布/提交证据或交付物 → `delivered`，否则 `ended`；
- `error` → `failed`（取错误摘要 `endError`）；`aborted` / `interrupted` → `interrupted`；`max-tokens` → `truncated`。
- `normalizeTurnEnd(reason)` 把字符串或对象（`{kind}` / `{reason:{kind}}` 等嵌套）统一成 `{ kind, error }`，兼容不同 DSH 版本。

### 5.4 百分比规则（`progressBasis`）

| 情况 | 百分比 | `progressBasis` |
| --- | --- | --- |
| 运行中、本轮有待办 | `min(99, (已完成 + 0.5×进行中) / 总数 × 100)` | `todo` |
| 运行中、无待办 | 当前阶段基数 `base`（封顶 99） | `stage` |
| 已结束（正常/已交付） | 100 | `final` |
| 待办陈旧（见 §5.5） | 100 | `final` |
| 失败/中断/截断 | 停在当前待办比例或阶段基数（保留快照） | `todo` / `stage` |

不使用工具调用次数线性累加百分比；运行中没有待办就是阶段基数，不伪造更细数字。

### 5.5 待办陈旧收口

本轮**正常结束/已交付**而待办仍未完成时：`todoStale=true`、`progressBasis='final'`、`line.stale=true`，计划节点全部置 `done` 且不逐个标完成时刻（只给总用时）；不声称「正在做」某条待办。失败/中断/截断保留原样。

## 6. 自适应进展线（line）

```
{
  kind: 'plan' | 'adhoc',
  kindLabel, note, precision: 'calibrated' | 'typical' | 'none', stale?,
  nodes: [{ key, label, title, state: 'done'|'current'|'pending',
            finishedAt?, durationMs?, etaAt?, etaMs? }],
  completedCount, totalCount, totalWeight?, weights?, remainingWeight?,
  etaMs, etaAt, etaBasisLabel, itemTypicalMs?, observedItems?, avgCodePerWeight?, currentCodeRatio?,
  codeLinesAdded, codeLinesRemoved, codeFiles, codeEdits
}
```

按本轮实际情况选型（`LINE_KINDS = { PLAN: 'plan', ADHOC: 'adhoc' }`）：

1. **按任务计划（plan）**——本轮有 `todo/write` 或计划动作：待办逐项成为节点，`done` 已完成 / `current` 进行中（无明确进行中时把第一个未完成当当前）/ `pending` 未开始。已完成节点给实际 `finishedAt`；运行中给每个剩余节点 `etaAt` / `etaMs`（见 §7）。
2. **无计划任务（adhoc）**——没有待办、没有计划：两点线「① 开始处理 → ② 完成回复」；不按工程阶段命名其进度，不套用计划估时。结束/失败时两点均为完成并给总用时。

## 7. 预计完成时间（ETA）推导

`deriveTiming(summary, now)` 产出 `turnElapsedMs / turnElapsedText`、`etaMs`、`etaAt`（绝对时刻 ISO）、`etaBasis`、`etaBasisLabel`、`etaOverdue`、`etaText`。只在 `running` 且已知本轮开始时间时给 ETA；结束后 `etaMs=null`，只保留实际用时。

### 7.1 plan：按计划逐节点估算

- **节点权重** `todoWorkloadWeight(content)`：重型动作（重构、架构、迁移、设计、实现、接入、联调、集成、搭建、生成…）= 1.6；轻型动作（验证、测试、检查、审查、文档、理解、排查…）= 0.6；其余 1.0。输出 `line.weights`、`line.totalWeight`。
- **单位权重估时** `itemTypicalMs`：观测到的「开始→完成」实际用时 ÷ 权重（≥1 秒、最近 5 个已完成样本）的均值，`precision='calibrated'`；没有样本用 `TODO_ITEM_TYPICAL_MS = 210_000ms`（每权重 3 分 30 秒），`precision='typical'`。
- **当前节点**：起点 = 观测到进入 `in_progress` 的时刻 → 没有则用最后快照时刻 → 再退到本轮开始时刻；已跑 `elapsedInItem`。按时间剩余 = `max(0, 估时×权重 − elapsedInItem)`。
- **代码实际进度校准**：若已完成节点里有代码产出，`avgCodePerWeight = Σ完成节点代码行 / Σ其权重`；当前节点已产生 `produced` 行 → `codeDone = min(0.9, produced / (avgCodePerWeight × 权重))`，按代码剩余 = `估时×权重×(1 − codeDone)`；当前节点剩余在两者间取更贴合实际的值。
- **后续节点**：从当前节点预计结束时刻起逐个累加 `估时×权重`。只有开始时刻可推得的节点才标 `etaAt/etaMs`；整条线 `etaAt/etaMs` 取最后一个未完成节点。
- 说明：整体仍是估算，`precision` 如实标注；进度条显示 `etaAt` 本地 HH:mm 与依据。

### 7.2 无计划线的兜底顺序

| 优先级 | 依据 | 公式 | `etaBasis` |
| --- | --- | --- | --- |
| 1 | `plan` 进展线 | 见 §7.1 的 `line.etaMs` / `line.etaAt` | `plan` |
| 2 | 本轮待办完成度 | `elapsed × (1 − r) / r`（`r` 很小或为 0 不除） | `todo` |
| 3 | 本会话历史轮次 | 最近 5 个已完成轮次（≥2 秒）平均用时 − 本轮已用 | `history` |
| 4 | 阶段经验值 | 当前阶段典型用时 × 任务复杂度倍率 − 本轮已用 | `stage` |

`STAGE_TYPICAL_MS`：需求分析 3′ / 方案设计 6′ / 编码实现 15′ / 测试验证 10′ / 代码审查 8′ / 发布交付 5′。无计划任务文案注明「无计划任务，粗估」。

### 7.3 文案与取整

- 取整到 5 秒；`etaMs > 0`：≥1 分钟 → `预计还需约 X 分钟`，<1 分钟 → `预计不到 1 分钟`；`etaOverdue=true` → `已超出估算用时，即将完成`。
- 运行中显示药丸：`预计 HH:mm 完成 · <依据>`；结束显示 `本轮用时 X`。
- `etaBasisLabel` 公开推算依据（计划工程量、权重合计、典型基准或已完成样本、代码校准、复杂度、并入的子智能体剩余用时）。

## 8. 任务复杂度识别

`live.complexity = { key, label, multiplier, score, factors }`：

| 档位 | 倍率 | 评分 |
| --- | --- | --- |
| `light` 轻量 | ×0.7 | score 0，或明确寒暄且无任何工作量/代码/委派信号 |
| `moderate` 中等 | ×1 | score 1–2 |
| `complex` 复杂 | ×1.35 | score 3–4 |
| `heavy` 重型 | ×1.75 | score ≥5 |

评分只用本轮可观测信号：计划工程量合计（≥8 +3、≥4 +2、≥2 +1）、代码改动量（增删合计 ≥600 行 +2，≥150 行或 ≥5 文件 +1）、委派子智能体数（≥3 +2，≥1 +1）、需求措辞中的重型/轻量关键词。`factors` 记录每项依据，界面悬停可见。复杂度不改变真实进度百分比。

## 9. 子智能体任务合并（`liveWithAgents`）

- **索引**：扫描各工作区会话日志头——首行 `session` 事件带 `origin:"subagent"` 与 `parentSession`，第二行 `subagent/descriptor.label` 作角色名；目录增量、8 秒节流、只解压日志头、并发 ≤ 8。
- **本轮窗口**：只纳入本轮开始（−1.5 秒容差）至本轮结束/现在（+5 秒）创建的直接子会话；历史轮次不混入。
- **每个子智能体**：`{ id, label, state, stateLabel, phaseLabel, percent, etaMs, etaText, active, turnNo, etaAt, etaOverdue, telemetry, health }`（按子会话自己的实况计算；读不到按 running/0% 处理）。
- **合并**：`agents`、`agentTotal`、`agentActive`；用委派数量重算 `complexity`；父会话运行中且有活跃子智能体时，把运行中子智能体的 `etaMs` 之和并入父 ETA，重算 `etaAt`、`etaOverdue=false`，`etaBasisLabel` 追加「+ N 个运行中的子智能体剩余用时」。子智能体结束后只保留在列表中，不再追加用时。

## 10. Host 接口

### 10.1 `sessionProgress` 服务（`ctx.provide('sessionProgress', api)`）

| 成员 | 说明 |
| --- | --- |
| `live(sessionId)` | 同步取该会话本轮实况（无则 `null`） |
| `liveWithAgents(sessionId)` | 合并本轮子智能体与复杂度后的实况（`/live` 与进度条使用） |
| `refreshChildIndex({force})` | 增量刷新父子会话索引（8 秒节流） |
| `readEvents(sessionId)` | 原始事件数组 |
| `warm(ids)` | 分批预热历史会话解析 |
| `turnSummary(sessionId, turn)` | 第 N 轮结束时的独立快照（只算到该轮结束） |

服务不提供任何任务导入、任务装饰、回调注册接口，也不依赖任何消费者。

### 10.2 HTTP 接口（`ctx.inject(['webServer'])` + `ctx.effect`）

- `GET /plugins/dsh-session-progress/live?sessionId=<id>` → `{ ok, sessionId, title, live }`；`live` 为 `liveWithAgents` 结果；缺 `sessionId` → 400；非 GET → 405。
- `GET /plugins/dsh-session-progress/turn?sessionId=<id>&turn=<N>` → `{ ok, sessionId, turn, found, summary }`；`turn` 为正整数；找不到 → `found:false, summary:null`；参数非法 → 400；非 GET → 405。
- `GET /plugins/dsh-session-progress/stream?sessionId=<id>` → `text/event-stream; charset=utf-8`：`cache-control: no-cache, no-transform`、`connection: keep-alive`、`x-accel-buffering: no`；连接后先发 `retry: 3000`、`hello` 事件，再立即发一份 `live` 快照；之后每 1000ms 检查内容指纹（标题、状态、百分比、阶段、轮次、工具/步骤、最后活动、健康、统计、进程等），变化即推、至少每 10 秒心跳一次；客户端断开即清理定时器与关闭处理。
- 所有处理函数外层 `try/catch`，异常 `logger.warn`，不返回伪进度。

## 11. 客户端 UI

### 11.1 加载与槽位契约

`client.js` 通过 `window.__ModuleLoader__.load({ id:'dsh-session-progress-plugin', factory(require) { … return { name, apply(ctx) } } })` 自注册；`apply(ctx)` 内用 `ctx.slots.inject(<槽位名>, () => ctx.slots.register({ name, id, order, inject(sessionId) { return { sessionId } } }, Component))` 注册组件，并用 `ctx.effect` 注入 `<style id="dsh-session-progress-style">`（已有则复用；卸载时移除自己创建的 style）。

| 槽位 | 组件 | 说明 |
| --- | --- | --- |
| `conversation.input.dock`（id `session-progress-dock`，order 20） | `SessionProgressDock` | 输入区 dock 流内的独立进度条 |
| `conversation.chat.turnTail`（id `session-progress-turn-end`，order 30） | `TurnEndTail` | 每一轮对话末尾的结束提示条 |

### 11.2 进度条

- **数据**：存在 `EventSource` 时优先连接 `/stream?sessionId=…`，收到 `live` 事件即更新并停止 2 秒轮询；连接失败自动回退 `/live` 轮询（最多重试 3 次，间隔 4 秒），页面隐藏断开、恢复可见重连；`useEffect` cleanup 清定时器、关闭 SSE、摘除监听。fetch 失败不抛错、不显示假数据。
- **自动隐藏规则**：只有实况非空且 `live.state !== 'empty'` 才渲染；否则返回 `null`，不占位、不留空行。不依赖任何外部任务数据；服务端实况缺失时客户端按公开字段兜底，仍无活动则隐藏。
- **内容**（自上而下）：左上角编程代码徽标（`pd-dock-glyph`，内联 SVG `</>`）→ 标题 → 状态点 + 状态文案 · 阶段文案 · 第 N 轮 → 复杂度芯片、子智能体芯片、ETA 药丸、百分比、复制按钮、齿轮设置、收起箭头 → 进度轨 → 健康徽标与提醒条（`.pd-dock-signals`）→ 本轮遥测条（`.pd-dock-telemetry`）→ 自适应进展线与脚注（正在做… / 本轮用时…）→ 子智能体逐个进度卡片 → 依据徽标 → 设置面板（展开时）→ 展开态脚注。
- **主题与设置**：根节点 `data-pd-theme`；偏好 `{ theme, showEta, showComplexity, showNodeTimes, showAgents, showTelemetry, showHealth, takeover, collapsed }`，默认 `auto`、各开关 `true`、`collapsed:false`；读写 `localStorage` 包 `try/catch`，失败回退默认。设置面板里的 7 个开关来自 `PREF_TOGGLES`，主题 5 套来自主题列表。
- **可访问性**：进度条 `role="progressbar"` + `aria-valuemin/max/now/valuetext`；进展线 `role="list"`、节点 `role="listitem"` 且当前节点 `aria-current="step"`；状态/序号点 `aria-hidden`；`@media (prefers-reduced-motion: reduce)` 关闭动画。收起箭头 `aria-expanded` 与 `aria-controls="pd-dock-body"` 同步，`aria-label` 在「收起进度条」/「展开进度详情」间切换。
- **布局安全**：进度条是 dock 槽位流内块级卡片（宽度随宿主 dock，不设 fixed、无 z-index 抢层）；`adhoc` 线保持单行芯片并 `flex-wrap: wrap`；`plan` 线是纵向任务清单（`flex-direction:column`）：每项整行圆角底，左侧 16px 序号/完成勾，中间标题完整换行不截断，右侧完成/预计时刻；脚注独占一行、完整换行。窄屏自动换行。
- **视觉系统 v2「工作台仪表」**（`client.js` 顶部 `var CSS` 为唯一来源）：面板圆角 14px、内边距 11px 14px、细描边 + 轻阴影，标题 12.5px/600，正文 12px，节点时间 11px tabular-nums；轨道 4px 细条，运行中斜纹 + 单向光带，完成后实色；5 套主题各自定义面板渐变、描边、阴影与状态色。
- **长计划折叠**：`plan` 节点超过 4 个时默认只展示前 3 项，出现「展开全部 N 项（还有 M 项）」按钮，点开显示全部并切换为「收起任务清单」；按钮带 `aria-expanded` 与 `aria-controls`，状态只在组件本地，不写偏好、不持久化。
- **接管原生任务清单（可逆、默认开，可关闭）**：DSH 原生任务面板由 `conversation-todo-dock` 注册到同一槽位 `conversation.input.dock`（`id:"todo"`，order 0），槽位系统没有公开的屏蔽/移除他人条目的 API。本插件不删除、不修改宿主节点与 React 树，只做两件事：① 当进度条可见且 `prefs.takeover !== false` 时，在 `document.documentElement` 上设置 `data-dsh-progress-owns-todos="1"`（模块级引用计数，多实例安全）；清理时最后一个实例撤销属性；② 自有样式表规则 `html[data-dsh-progress-owns-todos="1"] [data-testid="todo-panel"] { display:none !important }` 据此隐藏原生面板。进度条隐藏、组件卸载、插件停用/卸载或用户关掉开关后属性撤销，原生面板立即恢复。样式注入失败或组件异常时宿主原生面板保持原样。

### 11.3 轮末提示条（TurnEndTail）

- 每个 assistant 轮次末尾渲染一条；`props` 含 `sessionId`、`turn`（宿主传入轮次号），请求 `/turn?sessionId=…&turn=N`，`found` 时展示。
- 文案：`本轮任务结束` / `本轮已交付` / `本轮任务出错` / `本轮已中断` / `本轮输出被截断`（或 DSH 结束原因），并显示轮次、用时、工具调用次数、待办完成度（如 2/4）、产物数、错误摘要；`turn` 未提供或查询失败时不渲染。
- 不依赖进度条是否显示，也不依赖任何看板。

## 12. 稳定性、兼容性与性能

| 关注点 | 措施 |
| --- | --- |
| 插件生命周期 | Host：`ctx.effect` 注册路由/清理、SSE 断开清理；客户端：`ctx.effect` 注入样式并在卸载移除；React `useEffect` cleanup 清轮询定时器、SSE 与事件监听；`html` 标记按引用计数撤销 |
| 错误隔离 | 路由 try/catch + `logger.warn`；客户端注册与样式注入 try/catch；`localStorage` 失败回退默认；fetch 失败不抛错、不渲染假数据 |
| 不干扰宿主 | 只用公开槽位与 `webServer.register`；不写宿主 DOM 节点、不加载宿主私有模块；CSS 全部 `pd-*` 前缀且作用域限定；不监听全局键鼠；隐藏时返回 `null` 不占位；不使用 fixed 浮层。对宿主的唯一体感影响是「接管原生任务清单」，可关闭且可逆 |
| 与原生任务面板共存 | 不删除、不修改 `conversation-todo-dock` 与 `TodoPanel`；隐藏规则只命中 `data-testid="todo-panel"`，不影响其他宿主元素；关掉「接管任务清单」后原生面板照常折叠/展开 |
| 性能 | 事件按文件 mtime+size 缓存；历史预热分批；子智能体索引增量 + 8 秒节流 + 只读 48KB 头 + 并发 ≤ 8；客户端 SSE 优先 + /live 兜底；轮末查询仅在挂载/轮次变化时发生 |
| 内存/安全 | sessionId 白名单校验；不复制、不外传会话内容；只读会话日志 |
| 兼容旧数据 | 客户端对缺 `line` / `etaText` / `complexity` / `agents` / `telemetry` / `health` 字段兜底；`working` 状态映射；`normalizeTurnEnd` 兼容对象/嵌套原因；CSS 用标准变量 + `color-mix`/回退底色；不依赖特定 DSH 版本私有 API |
| DSH 升级风险 | 若宿主槽位/注册 API 变化，仅影响客户端注册与 Host 路由注册，核心纯函数与 HTTP 契约不变，可独立测试 |

## 13. 测试与验证

- **方式**：Node 内置 `node --test`，零外部依赖；纯函数直接测事件数组；Host 用假 ctx（`effect` 立即执行、`sessions` 假快照、`webServer.register` 捕获路由）驱动真实 `index.js`；客户端用假 React 运行时（hooks 状态/effect 调度）+ 假 `window.__ModuleLoader__` + 假 `document` / `localStorage` / `fetch` 驱动真实 `client.js` / `shared/activity.js`。
- **覆盖**：
  - `tests/activity.test.mjs`（27 项）：状态机、本轮边界、待办加权、待办陈旧、证据阶段、六阶段命名、plan 逐节点 ETA（权重/样本校准/代码折减/上限 0.9）、adhoc 两点线、复杂度评分与倍率、`deriveTiming` 各优先级与取整、`eventsUpToTurn`、`normalizeTurnEnd`、本轮遥测、健康度雷达、节奏与 ETA 置信度等；
  - `tests/live.test.mjs`（5 项）：服务 API 列表与降级、`/live` 不返回任务浮层、`/turn` 参数校验与 `found:false`、子智能体合并（活跃剩余用时并入 ETA、结束后不追加）、`refreshChildIndex`、SSE `/stream` 建连/事件/断开清理；
  - `tests/dock.test.mjs`（16 项）：进度条自动隐藏（无活动/空白会话）、两种进展线渲染、ETA 药丸、复杂度/子智能体芯片、主题与显示设置读写、`prefers-reduced-motion` 样式存在、轮末提示条、卸载清理（定时器/样式）、收缩与展开、长计划折叠、接管原生任务清单（仅进度条可见且开关打开时设置标记、清理/卸载撤销）、前沿遥测渲染与从设置关闭等。
- **结果**：运行 `npm test`（等价于 `node --test tests/activity.test.mjs tests/live.test.mjs tests/dock.test.mjs`）：**48/48 通过**（activity 27、live 5、dock 16）；`node --check` 检查 `client.js`、`index.js`、`shared/activity.js` 全部通过。

## 14. 部署与运行

- 源码位于仓库的 `dsh-session-progress/` 目录；根 `README.md` 与本文档位于仓库根目录。
- DSH profile（`~/.dsh/profiles/<profile>/package.json`）：`dependencies` 含 `"dsh-session-progress-plugin": "link:/absolute/path/to/dsh-session-progress-plugin/dsh-session-progress"`（发布后可使用版本号），`dsh.profile.bundles` 含 `"dsh-session-progress-plugin"`；`node_modules/dsh-session-progress-plugin` 指向插件目录。
- 更新流程：修改源码 → `npm test` → 刷新页面（客户端改动）或重启 DSH（Host 改动）确认。运行中的 DSH 不会热加载 Host 模块与已注入的客户端 bundle。

## 15. 已知限制与后续

- 阶段经验值、复杂度倍率、待办权重是按常见软件工程经验设计的启发式，不是对任意任务的承诺；有真实待办与已完成样本时会自动校准并透明显示依据。
- 待办只识别 `todo/write` 及计划类工具写入的常见结构；DSH 版本字段变化可能让某类任务退化为阶段基数（百分比仍可用，只是不细分）。
- 子智能体索引只覆盖本轮创建的直接子会话（按日志头 `parentSession/origin`）；更深层孙会话或未扫描到的运行中会话可能不纳入合并 ETA；扫描失败只影响子智能体展示。
- `deliverables/presented`、`todo/write` 等事件依赖 DSH 版本；缺失只影响「已交付」判定与待办细分。
- 「接管原生任务清单」依赖宿主元素 `data-testid="todo-panel"` 与槽位并存关系；若未来 DSH 改动该属性或原生面板不再挂载，规则可能失效或不再必要（届时进度条功能本身不受影响）。
- 进度百分比是实况识别而非质量评估。
- 纯 ES module、无构建链是刻意选择；若未来 DSH 客户端槽位注册约定变化，只需适配 `client.js` 的 `apply` 注册段与 `index.js` 的 `webServer.register` 段。

## 16. 前沿能力（2026-12-26）

在进度模型、自适应进展线、ETA 与「工作台仪表」v2 视觉之上新增以下能力，全部数据来自本轮真实事件流，缺数据时不渲染、不编造。

### 16.1 本轮遥测（`live.telemetry`）

`summarizeActivity` 按轮遥测（`turn/start` 重置，仅统计活跃轮次）：

| 字段 | 含义 | 来源 |
| --- | --- | --- |
| `tokens.{input,output,cacheRead,cacheWrite,context}` | 本轮输入/输出/缓存读取/缓存写入 token；`context = input + cacheRead` | `assistant/message` 的 `usage` 或 `message.usage`，兼容 `inputTokens/input_tokens/promptTokens`、`outputTokens/output_tokens/completionTokens`、`cacheReadTokens/cache_read_input_tokens/cacheRead`、`cacheWriteTokens/cache_creation_input_tokens/cacheWrite` |
| `cacheHitRate` | 缓存命中率 = `cacheRead / (input + cacheRead)`，保留 3 位小数；无上下文 token 时为 `null` | 同上 |
| `tools.{calls,errors,errorRate,repeated}` | 本轮工具调用次数、失败次数、失败率、同一工具连续失败 `{tool,count}`（≥2 次） | `tool/call` 记 `callId → name`；`tool/result` 的 `data.isError` 或 `message.isError` 计失败并按 `toolCallId` 回查工具名 |
| `steps` | 本轮执行的步骤数 | `step/start` |
| `code.{edits,files,linesAdded,linesRemoved}` | 本轮代码编辑次数、涉及文件数、增删行数 | `tool/call` 中 `apply_patch` / 写文件工具的补丁/内容统计（沿用 `measureCodeEdit`） |

`live.turnHistory`：最近 8 个轮次的记录 `{ turn, status, tools, errors, tokensIn, tokensOut, cacheRead, durationMs }`（内部保留最近 10 个）。`live.pace`：`{ samples, avgMs, lastMs, trend, confidence }`，样本为最近 5 个已完成轮次（≥2 秒），`trend` 在最近一轮相对之前均值 ±15% 时判为 `faster` / `slower`，否则 `steady`；`confidence` 为 `high`(≥4) / `medium`(≥2) / `low`。

界面：`.pd-dock-telemetry` 遥测条（`span.pd-dock-stat[data-metric=tokens|cache|tools|steps|code|pace]`，工具失败时加 `is-err` 与 `data-tool-errors`，节奏项带 `data-pace-trend`）。

### 16.2 健康度雷达（`live.health`）

`assessHealth(summary, now)` 返回 `{ score, level, signals[] }`：`signals[] = { key, tone: info|warn|danger, label, detail }`。

| key | 触发条件 | tone | 扣分 |
| --- | --- | --- | --- |
| `repeat-failure` | 同一工具本轮失败 ≥2 次 | danger | 35 |
| `error-rate` | 运行中且工具调用 ≥5 次、失败率 ≥30% | warn | 15 |
| `stalled` | 运行中且距上次活动超过 90 秒 | warn | 15 |
| `eta-overdue` | 运行中且 `etaOverdue` | warn | 15 |
| `context-heavy` | 运行中且上下文 token ≥120,000 | info | 5 |
| `failed` / `interrupted` / `truncated` | 本轮以对应非正常状态结束 | danger / warn / warn | 35 / 15 / 15 |

`score = max(0, 100 − Σ扣分)`；`level` 有 danger 为 `risk`，否则有信号为 `notice`，否则 `good`。`withTiming` 在合并 ETA 后重新计算 `health` 与 `etaConfidence`（不改入参）。

界面：顶栏 `.pd-dock-health.is-{good|notice|risk}[data-health][data-health-score]` 健康徽标（无信号显示「状态良好」，否则首个信号标签与 `+N`，悬停列出全部）；主体 `.pd-dock-signals` 逐条显示 `span.pd-dock-signal.is-{tone}[data-signal]`。

### 16.3 ETA 置信度（`live.etaConfidence`）

仅运行中且有 ETA 时给出：`plan` 依据在历史轮次样本 ≥2 时 `high`，否则 `medium`；`todo` 为 `medium`；`history` 在样本 ≥3 时 `high`、≥1 时 `medium`、否则 `low`；`stage` 为 `low`。界面：ETA 标题追加「置信度：高/中/低」，药丸带 `data-eta-confidence`。

### 16.4 子智能体逐个进度

`live.agents[]` 每项 `{ id, label, state, stateLabel, phaseLabel, percent, etaMs, etaText, active, turnNo, etaAt, etaOverdue, telemetry:{tokensOut,tools,errors}, health }`。界面：`.pd-dock-agents-row` 为每个本轮子智能体渲染一张 `.pd-dock-agent.is-active|.is-idle[data-agent][data-agent-state]` 卡片：名称、阶段/状态、运行中百分比、迷你进度条 `.pd-dock-agent-track > .pd-dock-agent-fill`。

### 16.5 SSE 实时推送（`GET /plugins/dsh-session-progress/stream?sessionId=<id>`）

- Host：`text/event-stream; charset=utf-8`、`cache-control: no-cache, no-transform`、`connection: keep-alive`、`x-accel-buffering: no`；先发 `retry: 3000`、`hello`，再 `send(true)` 立即发一份 `live` 快照；每 `STREAM_TICK_MS = 1000ms` 检查一次内容指纹，变化即推、至少每 10 秒心跳；`req.on('close')` 清理定时器。
- Client：存在 `EventSource` 时优先建立 SSE，收到 `live` 事件即更新并停止常规 2 秒轮询；失败自动回退 `/live` 轮询，最多重试 3 次（间隔 4 秒）；页面隐藏时断开、恢复可见时重连。

### 16.6 复制进展摘要

顶栏操作区 `.pd-dock-copy` 按钮：调用 `buildProgressText(...)` 生成纯文本摘要（标题、状态、百分比、ETA、进展线各节点及状态/时间、遥测、健康提醒、子智能体逐个进度），经 `navigator.clipboard.writeText` 写入剪贴板，成功后 1.6 秒内按钮变勾并加 `is-copied`；不可用时退回临时 `textarea + execCommand('copy')`。

### 16.7 新偏好与样式

- 偏好：`theme` + `showEta`、`showComplexity`、`showNodeTimes`、`showAgents`、`showTelemetry`、`showHealth`、`takeover` 七个开关 + `collapsed`，写入 `dsh-session-progress:prefs:v1`。
- 新增样式均在 `client.js` 的 CSS 模板内：`.pd-dock-health` 三态、`.pd-dock-signals`/`.pd-dock-signal`、`.pd-dock-copy`、`.pd-dock-telemetry`/`.pd-dock-stat`、`.pd-dock-agents-row`/`.pd-dock-agent` 等，全部复用 v2 主题变量（`--pd-accent/ok/warn/err/text-2/text-3/line/soft`），不写死颜色。

### 16.8 测试覆盖

`tests/activity.test.mjs` 覆盖本轮遥测、健康度雷达、节奏与 ETA 置信度；`tests/live.test.mjs` 覆盖 SSE `/stream` 建连/事件/断开清理；`tests/dock.test.mjs` 覆盖前沿遥测渲染与从设置关闭、接管原生任务清单撤销等。在 `dsh-session-progress` 目录执行 `npm test`，总计 **48/48 通过**。
