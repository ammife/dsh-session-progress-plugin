# DSH 会话进度插件 v0.4 升级方案（论证稿）

> 修订：§3.2、§3.3、§4.2、§4.3、§4.5 已被 [UPGRADE-PLAN-v0.4-STABILITY.md](UPGRADE-PLAN-v0.4-STABILITY.md) 修订（新增「终止」动作、子智能体/目标/原生续跑的唤醒源与收敛算法、兼容性矩阵、20 条稳定性验收用例）。冲突处以再论证稿为准。

- 日期：2026-12-27
- 适用：`dsh-session-progress-plugin` 0.3.0 → 0.4.0
- 状态：**已实现 v0.4.0**（2026-12-27）。方案与论证保留；实现落点：`dsh-session-progress/shared/diagnosis.js`、`control.js`、`index.js`、`client.js`，证据见 README「会话控制与错误诊断（v0.4.0）」与 `npm test`（67 项全绿）。
- 关联仓：`G:/dsh-progress`（插件目录 `dsh-session-progress/`）

## 0. 结论摘要

| 需求 | 方案要点 | 关键依据 |
| --- | --- | --- |
| 本轮出错时明确错误原因的识别和结论 | 新增纯函数诊断层 `shared/diagnosis.js`：保留 `turn/end` 的结构化错误码（`reason.error.code/status/requestId/providerRetryAfterMs`）与中止原因（`reason.reason.kind`），映射为「类别 + 一句话结论 + 建议动作 + 能否原地重试」；`/live` 增加 `diagnosis`，`/turn` 与轮末提示条展示 | 现在 `normalizeTurnEnd` 只留 `message` 字符串，把 `code` 等全部丢弃（`shared/activity.js` 约 719 行） |
| 接入会话「暂停 / 继续」按钮 | 在进度条操作区（`pd-dock-actions`）加按钮，经插件自有 `POST /control` 转发到宿主公开服务 `sessionController`：暂停 = `cancel({sessionId})`（`keepInbox:true`）；继续 = 优先原生空内容续跑，失败回退为带来源标记的续做消息 | DSH 没有「挂起生成」原语，`agent.cancel` 是唯一公开中止入口；`sessionController.prompt` 是唯一公开投递入口 |
| 会话任务/客户端重启后点按钮即可继续，无需在会话里发命令 | 断点不落盘：完全从会话事件推导（非活会话仍有开放回合 → 已中断；`turn/end` 为 `aborted(disposed)` / `interrupted` → 可继续）。宿主重启后点「继续」时由 `resolveAgent(sessionId)` 按需恢复会话再投递 | 宿主加载会话时会由 `dsh-session` 的 `repair.ts` 为开放回合补 `turn/end interrupted`；`resolveAgent` 支持未挂载会话 |
| 补足其它缺失功能/技能 | P0 见 §4；P1/P2 见 §6（原生重试、错误历史、子智能体失败聚合、可选自动重试、桌面通知、多会话总览、文档/技能配套） | 逐项给理由与取舍 |

---

## 1. 现状与差距（证据）

插件 0.3.0 是一个**只读**进度插件：宿主 `index.js` 只注册了三条 GET 路由（`/live`、`/turn`、`/stream`），客户端只注册两个槽位（`conversation.input.dock` 进度条、`conversation.chat.turnTail` 轮末提示条）。对照本次需求，差距如下。

### 1.1 错误只留了一句原始消息
- `turn/end` 的真实载荷是结构化的（`dsh-session/src/types.ts`）：
  - `{kind:'error', error: LlmFailure}`，`LlmFailure = {message, code, status?, providerRetryAfterMs?, requestId?, offloadImages?}`；
  - `{kind:'aborted', reason: AgentCancelCause}`，`AgentCancelCause = user | parent | hook | disposed | legacy`；
  - `{kind:'blocked'}`（preStep 被拒）、`{kind:'max-tokens'}`（截断）、`{kind:'interrupted'}`、`{kind:'forked'}`。
- `shared/activity.js` 的 `normalizeTurnEnd` 把 `error` 归一成 `{kind:'error', error: clip(e.message || e.code || ... , 200)}`：**丢了 code / status / requestId / providerRetryAfterMs**；`aborted` 一律归成 `interrupted`，**丢了中止原因**（用户主动停 vs 宿主重启/释放分不出来）。
- 健康雷达只有一条 `{key:'failed', label:'本轮出错', detail: endError}`，轮末提示条只有标题「本轮任务出错」+ 原始消息 + 固定提示「在该会话重试或发消息」。用户看不到「错在哪一类、是不是等一会就能好、该做什么」。
- 工具失败计数（遥测里的 `toolErrors`）与回合级失败混在一起看，没有区分。

### 1.2 没有任何会话控制能力
- 插件没有 POST 路由，也不调用任何宿主控制服务；界面只有复制摘要、设置齿轮、收起。
- 宿主公开的会话控制面（`dsh-api-session-controller`）：
  - `sessionController.cancel(request)`：要求会话已挂载（`agents.get(sessionId)`，否则 `session/not-found`），调用 `agent.cancel({kind:'user'}, {keepInbox:true})`，返回 `{accepted:true}`；
  - `sessionController.prompt(request, signal)`：`SessionPromptRequest = {requestId, sessionId, mode:'queue'|'steer', content, clientTimeZone?}`。`content` 为空数组时走「原生续跑」：仅当 `mode==='queue'`、会话空闲、失败轮次属于 `CONTINUABLE_FAILURES`（9 个码：`EMPTY_RESPONSE / INVALID_TOOL_ARGUMENTS / MALFORMED_RESPONSE / QUOTA / RATE_LIMIT / SERVER / STREAM_CLOSED / TIMEOUT / TRANSPORT`）且没有待处理的下一步用户消息；否则报 `session/agent-busy`（reason `NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT`）；
  - `sessionController.resolveAgent(sessionId)`：返回 `{agent}` 或 `{error}`，未挂载会话可按需恢复。
- 原生界面有「停止生成」「继续生成」：前者即 `session/cancel`；后者是「重试失败的那一步」（空内容），**不是**「从中断处续做任务」，且只在失败后、且失败码可重试时可用。用户要的「暂停/继续」更接近后者语义的扩展：中断后随时能续，且不需要在输入框敲命令。

### 1.3 重启后的现状
- 客户端刷新/重启：宿主仍在跑，`/stream`（SSE）和 `/live` 能重新连上，运行中的会话照常显示；但**已中断/已失败的会话在界面上没有可点的动作**，只能去输入框打字。
- 宿主/客户端整体重启：
  - 持久日志里停在 `turn/start` 没有 `turn/end` 的开放回合，会在会话加载时由 `dsh-session/src/repair.ts` 的 `openTurnClosers(..., 'interrupted')` 补齐（工具结果 `TOOL_NOT_STARTED / TOOL_OUTCOME_UNKNOWN`、`step/end`、`turn/end interrupted`）；运行中的中止走 `agent.cancel` 时 `turn/end` 为 `{kind:'aborted', reason:{kind:'disposed'}}`。
  - 插件直读磁盘时，宿主已死但会话尚未加载，日志仍是开放尾——当前 `summarizeActivity` 对非活会话的开放回合会判成 `running`（`activeTurn` 优先），属于误报。
- 宿主自带 `@deepseek-ai/dsh-session-auto-resume`（「会话续跑」，实验性、默认关闭）：启动时扫描未结算运行，按策略 `ask`（出恢复卡片等用户决定）或 `resume`（自动续跑），并发上限 2，只处理「宿主重启时未结束的回合」，不处理失败回合，也不处理用户主动停止。它的服务名是 `sessionAutoResume`，公开 `@Remote watch()` 流与 `decide({resume, dismiss, acknowledge})`。**不能假设用户启用了它**。

---

## 2. 目标与验收标准

1. 任一会话本轮出错，进度条与轮末提示条都给出：错误类别、错误码（有则显示）、一句话原因、一句话结论（下一步该怎么办）、是否可原地重试；未知错误保留原始消息与 `requestId`。
2. 运行中的会话可点「暂停」；暂停后按钮变为「继续」；点击「继续」无需在输入框输入任何内容，任务接着做。
3. 失败（可重试或不可重试）、截断、宿主重启/客户端重启后，只要本轮还有未完成工作，就出现「继续」按钮并可成功续做。
4. 不改宿主源码、不写会话日志、不依赖实验性 bundle；只用 `sessionController` / `agents` 公开服务。
5. 现有 3 个测试文件全绿，新增诊断/控制/按钮测试；版本 0.4.0 发布并同步 README / DESIGN / CHANGELOG。

---

## 3. 方案设计

### 3.1 错误原因识别与结论

**数据流**：`readEvents` → `summarizeActivity`（状态机）→ 新增 `diagnoseTurnEnd(normalized, ctx)` → `live.diagnosis` → SSE 指纹变化即推送 → 客户端进度条/轮末提示条渲染。

**第 1 步：保留结构化字段（`normalizeTurnEnd` 升级，向后兼容）**

```
error  → { kind:'error', error:<原字符串，兼容>, code, status, requestId, retryAfterMs }
aborted→ { kind:'aborted', error:<兼容文本>, abortCause:'user'|'parent'|'hook'|'disposed'|'legacy' }
blocked→ { kind:'blocked', error:<兼容文本> }
max-tokens → { kind:'truncated' }（不变）
```

**第 2 步：诊断目录（`shared/diagnosis.js`）**

输出 `{ code, category, categoryLabel, title, cause, conclusion, retryable, nativeRetry, actions:[...], requestId?, status?, retryAfterMs? }`。分类与结论口径：

| 类别 | 错误码（`LlmFailure.code` / 状态） | 结论（给用户看） | 原生重试 | 建议动作 |
| --- | --- | --- | --- | --- |
| 限流 | `RATE_LIMIT` | 提供方限流，稍等再试 | 是 | 等待（有 `providerRetryAfterMs` 显示倒计时）/ 换模型 |
| 配额/余额 | `QUOTA`、`ACCOUNT_QUOTA` | 额度或余额不足，重试不会立刻恢复 | `QUOTA` 是 / `ACCOUNT_QUOTA` 否 | 充值/换账号或换模型 |
| 服务端/网络/超时 | `SERVER`、`TIMEOUT`、`TRANSPORT`、`STREAM_CLOSED`、`HTTP_5xx` | 提供方服务或网络异常，通常可重试 | 是 | 直接重试；连续失败检查网络/代理 |
| 响应异常 | `EMPTY_RESPONSE`、`MALFORMED_RESPONSE`、`INVALID_TOOL_ARGUMENTS` | 模型返回异常，可重试；反复出现考虑换模型 | 是 | 重试 / 换模型 |
| 上下文超限 | `CONTEXT_WINDOW_EXCEEDED`、`MODEL_MAX_TOKENS`、`INVALID_MODEL_CONTEXT`、`MODEL_SWITCH_COMPACTION_FAILED` | 上下文超出模型上限，原样重试无效 | 否 | 压缩/新开会话/换大上下文模型后再「继续」 |
| 认证/凭据 | `AUTH`、`ACCOUNT_SIGN_IN_REQUIRED`、`ACCOUNT_TOKEN_INVALID`、`MISSING_CREDENTIAL`、`NO_CREDENTIAL_STORE`、`INVALID_CREDENTIAL` | 登录态或密钥无效，重试无效 | 否 | 重新登录 / 修正密钥后「继续」 |
| 提供方/模型配置 | `NO_ADAPTER`、`NO_DISCOVERY`、`DISCOVERY_*`、`UNKNOWN_MODEL`、`MODEL_UNSUPPORTED`、`UNSUPPORTED_OPTION`、`UNSUPPORTED_REASONING_EFFORT`、`UNSUPPORTED_CONTENT`、`INVALID_CONFIG/CATALOG/REQUEST/RESPONSE/...` | 当前模型或参数不可用 | 否 | 切换模型/修正参数后「继续」 |
| 内容被拒 | `CONTENT_REFUSED` | 提供方拒绝了本轮内容 | 否 | 调整请求/换模型后「继续」 |
| 客户端/能力限制 | `CLIENT_UPGRADE_REQUIRED`、`FILES_API`、`IMAGE_OFFLOAD_REQUIRED`、`REQUEST_EXTENSION`、`REQUEST_HEADERS` | 客户端版本或能力不支持 | 否 | 升级客户端 / 去掉不支持的附件 |
| 用户中止 | `aborted(user)` | 你暂停了本轮（不是错误） | — | 点「继续」接着做 |
| 系统中断 | `aborted(disposed)`、`aborted(parent/hook/legacy)`、`interrupted`、非活会话开放尾 | 宿主重启/释放或上级取消，本轮被中断 | — | 点「继续」接着做 |
| 被拦截 | `blocked` | 执行前被策略/钩子拦下 | 否 | 查看提示，处理后「继续」 |
| 截断 | `max-tokens` | 输出达到上限被截断 | — | 点「继续」让模型接着写 |
| 未知 | `UNKNOWN`、空码、`HTTP_4xx` 其他 | 未能归类的原因 | 否 | 展示原始消息与 `requestId`，可点「继续」；重复出现带 `requestId` 反馈 |

`nativeRetry = CONTINUABLE_FAILURES.has(code)`（与宿主同一份 9 码集合，本地常量，不外引宿主包）。

**第 3 步：状态与文案**
- `state==='failed'`：`stateLabel` 改为 `本轮出错 · <类别>`；健康信号 detail 用 `diagnosis.conclusion`。
- `abortCause==='user'`：`state==='interrupted'` 且 `stateLabel='已暂停'`（用户视角这不是错误）。
- `abortCause==='disposed'` / `interrupted` / 非活会话开放尾：`stateLabel='已中断 · 可继续'`。
- 非活会话（`!live`）且事件以 `turn/start`/`step/start` 结尾无 `turn/end`：`summarizeActivity` 新增入参 `{live:boolean}`（默认 true 保持旧测试不变），判 `interrupted`，诊断说明「宿主已重启/会话未在运行」。

**第 4 步：接口**
- `/live` 与 `/stream` 指纹加入 `diagnosis.code`、`diagnosis.category`、`abortCause`；
- `/live` 载荷新增 `live.diagnosis`（对象）与 `live.continuation = {available:boolean, mode:'retry'|'continue'|'none', reason}`；
- `/turn` 返回同样带 `diagnosis`（轮末提示条直接用）。

**第 5 步：展示**
- 轮末提示条 `TurnEndTail`：标题行「本轮任务出错 · 限流（RATE_LIMIT）」；第二行原因（原始消息，截断显示，可展开）；第三行结论 + 建议动作；右侧按钮「重试」（仅 `nativeRetry`）与「继续」。
- 进度条：`pd-dock-state` 旁增加诊断芯片（类别 + 码），`title` 放完整结论；`details` 行放结论首句。

### 3.2 暂停 / 继续按钮

**语义（必须写进 README，避免误解）**
- DSH 的 agent 循环没有「挂起」原语，插件也改不了宿主内核。**暂停 = 请求中止当前生成并保留队列**（`agent.cancel({kind:'user'},{keepInbox:true})`），已完成的工具调用与消息保留在日志里；**继续 = 从日志断点让模型续做**，不是进程级恢复。正在执行中的那一个工具调用会被中止，不会「接着跑一半」。
- 因此暂停后的状态是「已暂停（interrupted, user）」，点继续时发的是续做指令，由模型读上下文自行接着做。

**服务端（`index.js`）**
- `hub.api` 增加 `control(sessionId, action)`，`action ∈ {'pause','continue'}`；`registerRoutes` 增加 `POST /plugins/dsh-session-progress/control`：
  - 只接受 `POST` + `content-type: application/json`，校验 `sessionId` 为字符串且长度受限、`action` 枚举；拒绝跨站 `Origin`（同源检查）——这是唯一写入口，不做通用代理。
  - 返回 `{ok, action, message?, diagnosis?}`，错误用 4xx/5xx + `{ok:false, error:{code,message}}`。
- 暂停：取 `sessionController = ctx.get('sessionController')`；不存在则回退 `ctx.get('agents').get(sessionId)` 直接 `agent.cancel({kind:'user'},{keepInbox:true})`；会话不在运行（无 agent / 非 running）→ 409 `not-running`（幂等，不报错红）。
- 继续（`continue`）：
  1. `const r = await sessionController.resolveAgent(sessionId)`；`'error' in r` → 404 `session-unavailable` 带原因。宿主侧正在运行该会话（`hub` 最新摘要 `state==='running'` 或 `r.agent` 忙）→ 409 `already-running`。
  2. 若最新一轮 `diagnosis.nativeRetry === true`：先试原生重试 `sessionController.prompt({requestId: randomUUID(), sessionId, mode:'queue', content: []}, signal)`；成功即返回 `{ok:true, mode:'retry'}`。
  3. 否则（或上一步抛 `session/agent-busy`/`NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT`）：发续做消息 `content:[{type:'text', text: CONTINUE_TEXT}]`，`mode:'queue'`，`source:{kind:'dsh-session-progress'}`（`prompt` 第二参传 `new AbortController().signal`）。返回 `{ok:true, mode:'continue'}`。
  4. 并发保护：`hub` 内 `pendingControls` 按 `sessionId` 记 Promise；重复点击直接复用/返回 409 `pending`；成功后清除。`CONTINUE_TEXT` 固定文案：「（会话进度插件）请继续完成上一轮被中断/失败的任务：先核对当前工作区与会话上下文，确认已完成与未完成的部分，从中断处接着做，不要重做已完成步骤；完成后按原要求给出结论。」
  5. 若原生续跑服务存在且该会话处于 `awaiting-decision`：优先 `sessionAutoResume.decide({resume:[sessionId]})` 交给宿主的队列与去重（可选增强，检测不到就跳过，不依赖）。
- 暂不需要插件自持状态文件：暂停/继续的意图都能从事件（`aborted(user)` / 后续 `turn/start`）读出来，少一份可能与日志不一致的持久化状态。若将来要「暂停后宿主重启仍保持暂停」，再考虑落盘暂停标记（见 §6 P1）。

**客户端（`client.js`）**
- `SessionProgressDock` 操作区 `pd-dock-actions`（约 1080–1127 行）在 `pd-dock-pct` 之前插入按钮组 `pd-dock-ctl`：
  - `state==='running'` → 显示「暂停」（`aria-label="暂停本轮生成"`，图标双竖线）；
  - `live.continuation.available`（即 `interrupted`/`failed`/`paused`/`truncated` 且非 running）→ 显示「继续」（图标播放三角）；
  - 点击后 `controlPending` 状态禁用按钮并显示「暂停中… / 继续中…」；`fetch(apiUrl('/control'), {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({sessionId, action})})`；失败在 dock 内联一条 `pd-dock-ctl-err`（3 秒后自动消失或下次成功清除）；成功后立即 `refresh()` 一次 `/live`（不等 1 秒 tick）。
  - 按钮在收起态（collapsed）也显示，保证收起时仍可暂停/继续。
- `TurnEndTail`：新增「重试」「继续」按钮（同 `postControl`，`action:'continue'`；重试 = 若 `diagnosis.nativeRetry` 则 `action:'continue'` 走原生重试分支，按钮文案区分「重试」与「继续」）。失败提示就地显示。
- 样式：沿用现有 CSS 变量与 `pd-dock-*` 命名，新增 `pd-dock-ctl`、`pd-ctl-btn`、`pd-ctl-btn.is-primary`、`pd-ctl-spin`、`pd-dock-diag`；键盘可达（原生 `button`）、`title` 给完整结论。
- SSE 在 `turn/end`（abort/error）后会因指纹变化推送新状态，按钮自动切换，无需刷新页面。

**状态机**

```
running ──暂停(cancel user)──▶ interrupted(已暂停) ──继续──▶ running
running ──error──▶ failed ──重试(空内容,可重试码)──▶ running
                       └──继续(续做消息)──▶ running
running ──宿主重启/disposed──▶ interrupted(可继续) ──继续──▶ running
running ──max-tokens──▶ truncated ──继续──▶ running
running ──completed 且待办未完──▶ paused ──继续──▶ running
delivered / ended(无未完工作) ── 不显示「继续」
```

| 状态 | 暂停 | 继续 | 重试 |
| --- | --- | --- | --- |
| running | ✔ | – | – |
| interrupted / paused / truncated | – | ✔ | – |
| failed（可重试码） | – | ✔ | ✔（空内容，失败那步原样重跑） |
| failed（不可重试码） | – | ✔（提示先修复原因） | – |
| delivered / ended / empty | – | – | – |

### 3.3 重启后继续

| 场景 | 事件/日志表现 | 插件判定 | 用户动作 |
| --- | --- | --- | --- |
| 客户端刷新/重开，宿主在跑 | SSE 重连；事件流不变 | 与重启前一致 | 运行中无需操作；已中断/失败直接点「继续」 |
| 宿主重启（会话已被加载） | 开放回合被 `repair.ts` 补 `turn/end interrupted`；或 `turn/end aborted(disposed)` | `interrupted`，诊断「宿主重启/释放，可继续」 | 点「继续」→ `resolveAgent` → 续做消息 |
| 宿主崩溃后尚未加载该会话 | 磁盘日志仍以 `turn/start` 结尾（开放尾） | 非活会话 + 开放尾 → `interrupted`（修掉现在误报 running 的问题） | 同上；`resolveAgent` 会按需加载 |
| 任务正常结束 | `turn/end completed` | `delivered` / `ended` | 无按钮 |
| 用户开启原生 `session-auto-resume` 且策略 `resume` | 宿主启动即自动续跑 | 会话变 `running` | 按钮自动隐藏；文档提示两种策略的差异 |

**为什么不用插件自己的断点文件**：断点信息（最后一轮、失败码、待办、中止原因）本来就在会话日志里；另存一份只会在崩溃窗口里产生「文件说在跑、日志说停了」的分歧。事件推导 + `resolveAgent` 按需恢复已经覆盖客户端/宿主重启两种场景，且保持插件「零写入」的既有定位。

### 3.4 改动点清单（文件级）

| 文件 | 改动 |
| --- | --- |
| `shared/diagnosis.js`（新） | 诊断目录、`diagnoseTurnEnd`、`CONTINUE_TEXT`、`CONTINUABLE_FAILURE_CODES` |
| `shared/activity.js` | `normalizeTurnEnd` 保留 `code/status/requestId/retryAfterMs/abortCause`；`summarizeActivity(events, opts?)` 支持 `live:false` 开放尾判定；输出 `diagnosis`、`continuation`、新 `stateLabel`；健康信号 detail 用结论 |
| `index.js` | `hub.control`、`POST /control`、SSE 指纹纳入诊断字段、`/live`/`/turn` 带 `diagnosis`/`continuation`、同源校验 |
| `client.js` | `pd-dock-ctl` 暂停/继续按钮与 pending/error 态；`TurnEndTail` 诊断卡片与「重试/继续」；新 CSS；`refresh()` 暴露给按钮 |
| `package.json` | 版本 0.4.0；`scripts.test` 加入 `tests/diagnosis.test.mjs`；files 加入 `shared/diagnosis.js` 不需要（shared 整目录已列） |
| `tests/diagnosis.test.mjs`（新） | 每个类别至少一个码的映射；`nativeRetry` 仅 9 码；abort 四因；未知码兜底 |
| `tests/activity.test.mjs` | 结构化字段保留、非活会话开放尾、stateLabel/健康信号/continuation |
| `tests/live.test.mjs` | `POST /control` 暂停调用 `cancel({sessionId})`、继续先空内容重试再回退文本、409/404/405/跨站拒绝、`/live` 带 diagnosis |
| `tests/dock.test.mjs` | running 显示暂停、点击 POST；interrupted/failed 显示继续；pending 禁用；TurnEndTail 渲染类别/结论/码与按钮 |
| `README.md` / `DESIGN.md` / `CHANGELOG.md` | 新能力说明、暂停语义与限制、诊断码表、0.4.0 条目 |

---

## 4. 方案论证

### 4.1 错误识别：为什么用「结构化码映射」而不是其它
| 备选 | 评价 |
| --- | --- |
| A. 对 `error.message` 做关键词/正则 | 文案随提供方变化、i18n 会失效；同一条 message 可能对应不同可重试性。**否** |
| B. 读 `turn/end` 的结构化 `error.code` + `abort.reason.kind`，本地目录映射，未知码兜底展示原始信息 | 码是宿主 `LLM_FAILURE_CODES` 的稳定枚举，`retryable` 与宿主 `RETRY_CODE_CHOICES` 一一对应；纯函数、可单测、离线。**选 B** |
| C. 失败时调用模型解释错误 | 额外花钱、失败时未必可用、延迟高；且属于诊断增强不是识别。**否**（可作 P2 可选） |

- 与原生的一致性：`nativeRetry` 直接对齐宿主 `CONTINUABLE_FAILURES` 的 9 个码，避免「界面说能重试、点了宿主拒绝」。
- 兼容：`endError` 字符串字段保留，旧版客户端/旧测试不破；`normalizeTurnEnd` 返回对象只增字段。

### 4.2 暂停：为什么是「取消 + 保留队列」而不是「挂起」
| 备选 | 评价 |
| --- | --- |
| A. 真正的挂起/恢复（冻结 agent 循环） | 需要改 `dsh-agent-loop` 内核，插件无权也超出范围；且模型流式响应、工具进程无法安全冻结。**否** |
| B. `agent.cancel({kind:'user'},{keepInbox:true})` + 记录为「已暂停」+ 「继续」发续做消息 | 完全走宿主公开 API；队列保留（用户暂停前排队的消息不丢）；日志完整。代价：当前工具调用被中止、续做靠模型读上下文。**选 B** |
| C. 只隐藏/禁用界面 | 不满足「可继续工作」。**否** |

- 通过 `sessionController.cancel` 而不是直接 `agent.cancel`：前者是面向 UI 的公开入口（含子智能体归属校验），语义与原生「停止生成」一致；`sessionController` 缺失时才回退 `agents`。
- 暂停与「停止」的区别只在插件层记录意图：`abortCause==='user'` 一律显示为「已暂停」并给「继续」——原生停止后本来也允许用户再发消息，这里只是把「再发消息」变成一次点击。

### 4.3 继续：为什么「空内容原生重试优先，文本续做兜底」
| 备选 | 评价 |
| --- | --- |
| A. 一律发「请继续」文本 | 对可重试的临时故障（限流/超时）会多一条用户消息、且模型可能重新规划而不是重跑失败步骤。**不够好** |
| B. 一律空内容原生重试 | 仅 9 个码、仅失败空闲会话可用；中断/暂停/截断/不可重试错误全部不行。**不够全** |
| C. 先试空内容（仅 `nativeRetry` 时），失败或不可用回退文本续做，`source.kind='dsh-session-progress'` 标记来源 | 两种情况各用最合适的机制；来源标记让日志可辨认、避免与用户手打消息混淆。**选 C** |
| D. 依赖 `session-auto-resume` | 实验性、默认关、只管宿主重启，用户主动暂停/失败不覆盖。**只能作可选增强，不作依赖** |

- 文本续做用 `mode:'queue'`：与原生输入框提交一致；`requestId` 每次随机生成，满足宿主「持久化入箱身份」要求。
- `resolveAgent` 先于投递：解决「宿主重启后会话尚未挂载」的 404；`'error' in r` 时把宿主原因透传给界面。
- 幂等/防抖：`pendingControls` + 「已 running 则 409」防止连点产生两条续做消息；SSE 推送 `turn/start` 后按钮自动消失。

### 4.4 客户端接入：为什么走插件自有 HTTP 路由
- 客户端插件运行在浏览器侧，调宿主服务需要 typert RPC 通道与授权声明；本插件已经有 `/live`、`/turn`、`/stream` 三条同源路由与 `apiUrl()`，再加一条 `POST /control` 是最小改动、不新增依赖、不碰宿主配置。
- 写路由只接受 `{sessionId, action}` 两个字段、动作枚举固定，不接受任意 prompt 文本，避免变成通用注入面；同源校验挡住跨站页面调用。
- 不新增第二个界面挂载点：按钮只放在现有进度条与轮末提示条内，符合「一个能力一个挂载点」。

### 4.5 风险与限制
| 风险 | 说明 | 应对 |
| --- | --- | --- |
| 依赖宿主服务名/签名 | `sessionController.prompt/cancel/resolveAgent` 是跨版本公开服务，但 DSH 升级可能调整参数 | 调用集中在 `hub.control`；`typeof fn === 'function'` 检测；缺失时返回明确错误；测试用假服务注入 |
| 续做不是进程级恢复 | 被中止的工具调用不会「续跑」，模型可能重复一次只读工具调用 | 文案要求先核对状态、不重做已完成步骤；README 明示 |
| 原生 `auto-resume=resume` 与暂停意图冲突 | 用户暂停后宿主重启，原生策略可能自动续跑 | 文档说明；P1 再评估持久化暂停标记 |
| 无重试码但实际可恢复（如 429 被映射为 HTTP_429） | `HTTP_${number}` 码不在 9 码内 | 诊断表把 `HTTP_429` 归限流、`HTTP_5xx` 归服务端，但 `nativeRetry` 仍以宿主 9 码为准，界面给「继续」文本兜底 |
| POST 路由安全 | 本地 Web GUI 同源 | 同源校验 + 固定动作枚举 + 无任意文本入参 |

---

## 5. 其它缺失功能/技能补足清单

**P0（与本次需求同批，v0.4.0）**
1. 结构化错误诊断（§3.1）。
2. 暂停 / 继续按钮 + `POST /control`（§3.2）。
3. 重启后可继续：非活会话开放尾判定、`resolveAgent` 按需恢复、原生重试优先（§3.3）。
4. 轮末提示条的「重试 / 继续」按钮与诊断卡片。
5. 文档：README 增「暂停与继续」「诊断码表」「重启续做」三节；DESIGN 增控制面时序；CHANGELOG 0.4.0。

**P1（下一版，v0.5.0 候选）**
6. 错误历史：`turnHistory` 每轮记录 `{code, category}`，轮末小结/复制摘要带上；用于判断「同一个错误反复出现」。
7. 子智能体失败聚合：子会话 `turn/end error` 映射到父级健康信号「子智能体失败：<类别>」，点击可展开；当前只统计子智能体状态与进度。
8. 可选自动重试（默认关）：仅对 `RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / STREAM_CLOSED` 做有上限的退避重试（尊重 `providerRetryAfterMs`，最多 N 次），设置面板开关；涉及工具副作用，必须显式开启并显示剩余次数。
9. 持久化「用户暂停」标记：宿主重启后仍显示「已暂停」而非「已中断」，并在原生 `auto-resume=resume` 时提示冲突（需要插件数据目录，先确认宿主提供的存储位置）。
10. 桌面/声音通知：长任务结束或失败时提醒（可选开关），依赖浏览器 Notification 权限。

**P2（按需）**
11. 多会话总览条：列出最近会话的状态/错误芯片，点击切换（当前 dock 只服务当前会话）。
12. 诊断码表外置 JSON + 中文/英文文案切换；`HTTP_4xx` 细分。
13. 可选「用模型解释未知错误」（BYOK、仅在用户点击时调用）。
14. 与 `dsh-goal` 的 pause/resume 对齐：会话有活跃 goal 时，暂停会话是否同步暂停 goal（需宿主 goal 服务公开面确认后再定）。
15. 配套 DSH 技能：`session-progress-triage`（读取本插件 `/live` 诊断，指导用户按类别处理限流/认证/上下文超限）；发布前提供 README 故障排查表即可，技能作为可选。

**明确不做**
- 不改宿主 `dsh-agent-loop` / `dsh-session` 源码；不写会话日志；不注册新的会话槽位；不做通用命令面板/远程控制代理。

---

## 6. 测试与验收计划

遵循仓内红线：开发中只做静态自检，交付前统一跑一次 `npm test`（`node --test tests/activity.test.mjs tests/live.test.mjs tests/dock.test.mjs tests/diagnosis.test.mjs`），失败即停、只修失败项并定向复验。

1. **diagnosis 单测**：13 个类别各取代表码断言 `category/nativeRetry/conclusion` 非空；9 个 `CONTINUABLE_FAILURES` 的 `nativeRetry===true`、其余常见码为 false；`aborted` 四因文案；`blocked`/`max-tokens`；未知码带 `requestId`。
2. **activity 单测**：`normalizeTurnEnd({kind:'error',error:{code:'RATE_LIMIT',message:'x',status:429,requestId:'r',providerRetryAfterMs:5000}})` 保留字段；`summarizeActivity(events,{live:false})` 对开放尾返回 `interrupted` 且 `continuation.available`；`aborted(user)` 的 `stateLabel==='已暂停'`；旧用例不改断言仍通过。
3. **live 单测**（假 `ctx` 注入 `sessionController`/`agents`）：`POST /control {action:'pause'}` → `cancel({sessionId})` 被调用一次、返回 `{ok:true}`；非 running → 409；`continue` 对 `RATE_LIMIT` 失败轮先以 `content:[]`、`mode:'queue'` 调 `prompt`；对 `AUTH` 失败轮直接以非空 `content` 且 `source.kind==='dsh-session-progress'` 调 `prompt`；`prompt` 抛 `session/agent-busy` 时回退文本；`resolveAgent` 返回 `{error}` → 404；`GET /control` → 405；跨站 `Origin` → 403；`/live` 含 `diagnosis` 与 `continuation`。
4. **dock 单测**（沿用 vm 假 React harness）：running 渲染「暂停」按钮、点击后发出 `POST /control` body `{sessionId, action:'pause'}`；interrupted 渲染「继续」；pending 时 `disabled`；`TurnEndTail` 渲染「限流」「RATE_LIMIT」与结论文案；不可重试码不渲染「重试」。
5. **手工验收（交付前一次）**：在运行中的 DSH 里触发一轮长任务 → 点暂停 → 进度条显示「已暂停」与「继续」→ 点继续 → 新回合开始且无需输入；重启宿主后（客户端重开）对中断会话点「继续」→ 任务续做；对一个限流/断网失败轮检查提示条给出类别与结论。

## 7. 实施顺序与版本

1. `shared/diagnosis.js` + 测试（纯函数，无依赖）。
2. `shared/activity.js` 字段保留、`live` 入参、`diagnosis`/`continuation` 输出 + 测试。
3. `index.js` 控制路由 + `/live`/`/turn` 载荷 + 测试。
4. `client.js` 按钮与诊断卡片 + 测试。
5. 文档（README/DESIGN/CHANGELOG）+ 版本 0.4.0；一次 `npm test` 全绿后提交、发布 GitHub release。

## 8. 需要用户裁决的点

1. 暂停语义接受「中止当前生成 + 保留队列，继续时由模型从断点续做」吗？（DSH 无挂起原语）
2. 「继续」默认对可重试失败码先走原生空内容重试、其余发续做文本，是否认可？
3. 暂停/继续按钮只放在进度条操作区与轮末提示条（不新增浮层/命令），是否认可？
4. 是否本轮一并做 P1 第 6 项「错误历史」？其余 P1 项留到 0.5.0。
