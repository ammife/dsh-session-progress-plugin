# DSH 会话进度插件 v0.4 · 「暂停 / 终止 / 继续」稳定兼容运行再论证

> 本文是对 [UPGRADE-PLAN-v0.4.md](UPGRADE-PLAN-v0.4.md) 的修订与补强，**只做论证，不改代码**。
> 修订范围：原文 §3.2（暂停/继续按钮）、§3.3（重启后继续）、§4.2、§4.3、§4.5。原文其余章节不变。
> 依据：本机 DSH `0.3.0-rc.5`（`D:\deepseek\resources\app.asar`）源码实读；插件现状 `G:/dsh-progress/dsh-session-progress` v0.3.0。
> 状态：**已实现 v0.4.0**（2026-12-27）；下方论证保留，实现落点见 `dsh-session-progress/control.js`、`shared/diagnosis.js`、`index.js`、`client.js` 与 `tests/control.test.mjs`（`npm test` 67 项全绿）。
>
> 结论先行：**只调 `sessionController.cancel` / `prompt` 两个接口做不出稳定的暂停、终止、继续**。宿主里存在 5 类会「把会话重新唤醒」的机制，必须按本文的收敛算法统一处理，否则会出现「点了暂停又自己跑起来」「点了终止队列里下一条又开了」「子智能体还在跑」「目标继续自动开新一轮」等问题。

---

## 0. 三个动作的重新定义（用户语义）

| 动作 | 用户预期 | 必须保证的不变量 |
| --- | --- | --- |
| **暂停** | 立刻停下当前生成，之后不再自动跑；已排队的消息不丢 | 收敛后会话保持 idle，**没有任何自动唤醒源**；队列里的人工消息原样保留 |
| **终止** | 立刻停下当前生成，**并丢弃排队中的待发消息**，让这个会话彻底不动；之后仍可手动继续 | 收敛后 idle、队列清空、目标暂停、子智能体已中断；不会因任何残留消息自启 |
| **继续** | 不在输入框发命令，点按钮就能从断点接着做 | 无论处于「用户暂停 / 已终止 / 失败 / 截断 / 宿主或客户端重启 / 目标暂停 / 原生续跑待决策」哪种状态，一次点击恰好触发一次续做；重复点击不重复投递 |

**「终止」不是删除会话、不是清空上下文**：日志完整保留，「继续」仍然可用。它与「暂停」的唯一区别是：终止会清掉排队消息（避免它们把会话立刻带回运行态），并把目标置为暂停。

---

## 1. 为什么「只调 cancel」不稳定：宿主里的 5 个唤醒源

以下均为源码事实（行号为 asar 内路径）。

### 1.1 队列：`cancel` 默认保留队列 → 下一条立刻开新一轮

`dsh-api-session-controller/src/commands.ts` 的 `cancel` 调 `agent.cancel({kind:'user'}, {keepInbox:true})`。
`dsh-agent-loop/src/inbox.ts` 的 `keepInbox:true` 只保留队列。只要 `inbox.nextTurn` 里有一条人工消息，当前回合中止、会话回到 idle 的瞬间，驱动就会领取它并开新回合。
**后果**：用户点了「暂停」，界面闪一下又变回运行中。
**结论**：**暂停必须检查队列**；队列非空时暂停不成立（要么先终止，要么等队列跑完）。

### 1.2 子智能体：父回合中止**不会**传播到已启动的子智能体

`dsh-tool-subagent/src/index.ts:356`：`exec.signal` 只传给 `ctx.subagents.startActivation({...signal:exec.signal})`；`dsh-subagent` 的 manager 只用该 signal 做启动阶段与 `agents.create` 的 options。Activation 一旦发布，**父回合 abort 不会取消子智能体**。
**后果**：暂停父会话后，子智能体继续跑、继续烧 token、继续改工作区。

### 1.3 子智能体结算通知：会**唤醒**空闲的父会话开新回合

`dsh-subagent` 的 `continuation-messages.ts:169-175`：子智能体完成或被中断后，结算消息以 `source.kind` 为 `'subagent-settled'` 投递给父会话；投递走 `sendWaking(parent, settlement, parent.status==='idle' ? 'queue' : 'steer')` —— **父会话空闲时是直接入队并唤醒**。
同类自动来源还有 `'agent-message'`、`'goal'`。
**后果**：即使父回合已中止、队列里没有人工消息，只要还有运行中的子智能体，它一结束（或被我们中断后结算）就会把父会话重新叫醒。
**结论**：暂停/终止必须：① 先中断全部运行中的后代（`ctx.subagents.listDescendants(sessionId)` → `interrupt(childId, {kind:'user'})`，按 depth 倒序）；② 清掉 inbox 中来源为 `subagent-settled` / `agent-message` / `goal` 的残留消息（`agent.inbox.remove(messageId)`，持久删除）；③ 收敛循环里反复复查，防止迟到结算再次唤醒。

### 1.4 目标（goal）：回合结束/中止后会自动排下一轮

`dsh-goal-round-driver` 在 `agent/status` 变 idle 且本轮 attempt 被取消时调 `goals.pause`；但目标本身处于 armed 时，下一轮是它自己排的。只 `cancel` 不 `goals.pause`，目标驱动的回合会再次启动。
**结论**：暂停/终止第一步先 `ctx.get('goals')?.pause(agent, {id, revision})`；继续时若目标是 paused，优先 `goals.resume(...)`，由目标驱动自己排下一轮，**不要**再额外发文本，避免双发。

### 1.5 宿主重启 / 原生「会话续跑」：两套自动恢复会和插件打架

- 宿主重启后，未结算的回合由 `dsh-session/src/repair.ts` 的 `openTurnClosers(..., 'interrupted')` 补 `turn/end interrupted`；运行中收到 `disposed` 的中止则是 `turn/end aborted(disposed)`。
- 原生 `dsh-session-auto-resume`（实验性 bundle，默认关闭；配置 `policy` = `default | ask | resume`）在宿主启动时扫描带运行标记的会话：`resume` 策略会自动恢复；`ask` 策略发「待决策」视图。它**只处理宿主重启遗留的未结算回合**，不处理用户暂停/失败回合。
- 若用户开了原生自动续跑：插件「继续」对处于 `awaiting-decision` 的会话应直接调 `sessionAutoResume.decide({resume:[sessionId], dismiss:[], acknowledge:[]})`，复用原生恢复（其内部会 `resolveAgent` → 空闲才投递 → 已在运行则跳过，天然防重）；若原生策略已自动恢复，插件看到会话已在运行则直接返回「已在运行」，不再投递。

---

## 2. 稳定性设计：把「一个 API 调用」改成「收敛到静止状态」

### 2.1 每会话互斥锁（单宿主进程内）

```
controls: Map<sessionId, { action, promise }>
```
- 同一会话同一时刻只允许一个控制操作在跑；并发点击：同 action 复用同一个 Promise；不同 action 返回 `409 {code:'pending'}`（客户端按钮本就会禁用）。
- 宿主是单进程，多个浏览器标签页共享同一把锁；跨重启靠 `requestId` 幂等（见 2.4）。

### 2.2 收敛算法（暂停 / 终止共用）

```
async converge(sessionId, action):            // action: 'pause' | 'terminate'
  deadline = now + QUIESCE_TIMEOUT_MS (8000)
  report = { degraded: [], interrupted: [], clearedQueued: 0 }
  # 0) 前置检查（暂停专属）：队列里有人工消息 → 不成立，直接返回 409 queue-not-empty
  #    （不先 cancel，避免「取消完才发现暂停不了」）
  #    人工消息 = inbox.nextTurn ∪ inbox.nextStep 中 source.kind === 'user'（及无 source 的旧格式）的消息
  for round in 0..MAX_ROUNDS-1 (6) while now < deadline:
    r = await sessionController.resolveAgent(sessionId)   # 支持冷会话；冷会话对 pause/terminate = 无事可做
    if r.error: return { ok:false, code:r.error.code }
    agent = r.agent

    # 1) 目标：先暂停，阻断「idle 后自动排下一轮」
    goals = ctx.get('goals')
    g = goals?.get(agent)
    if g && g.phase !== 'paused' && g.phase !== 'cleared':
        try goals.pause(agent, {id:g.id, revision:g.revision}) catch e report.degraded.push('goal:'+e.code)

    # 2) 子智能体：中断所有运行中的后代（深度倒序）
    subs = ctx.get('subagents')
    if subs && typeof subs.listDescendants === 'function':
        rows = await subs.listDescendants(sessionId)
        running = rows.filter(x => x.kind==='child' && x.activity==='running').sort(by depth desc)
        for row of running: subs.interrupt(row.id, {kind:'user'})   # fire-and-return；保留其 inbox
        report.interrupted += running.map(id)
    else if agent.status === 'running' or 曾有过子智能体:
        report.degraded.push('subagents-service-unavailable')       # 无法保证子智能体被停

    # 3) 清理自动唤醒消息（仅暂停；终止在下一步整队清空）
    if action === 'pause':
        for m of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]:
            if m.source?.kind in {'subagent-settled','agent-message','goal'}:
                agent.inbox.remove(m.id)

    # 4) 停根回合
    if action === 'terminate':
        cleared = pendingCount(agent.inbox)
        agent.cancel({kind:'user'}, {keepInbox:false})   # 无论是否 running：空闲时也清空 inbox，无副作用
        report.clearedQueued = cleared
    else if agent.status === 'running':
        agent.cancel({kind:'user'}, {keepInbox:true})    # 等价于 sessionController.cancel，但省一次查表

    # 5) 等静止（有时限）；取消是异步的，cancel() 返回 ≠ turn/end 已落盘
    try await withTimeout(agent.whenIdle(), remaining)
    catch: break    # 超时

    # 6) 宽限窗口后复查：迟到的子智能体结算可能刚把父会话叫醒
    sleep(SETTLE_GRACE_MS = 300)
    再列一次 listDescendants；若 agent.status==='running' 或有 running 后代 → 进入下一轮（再暂停目标/中断/清理/取消）

    # 7) 收敛判定
    if agent.status !== 'running' && runningDescendants.length === 0:
        if action === 'pause':
            human = countHumanPending(agent.inbox)
            if human > 0: return { ok:false, code:'resumed-by-queue', pending:human }   # 并发输入抢跑
            return { ok:true, state:'paused', report }
        return { ok:true, state:'terminated', report }

  return { ok:false, code:'not-quiescent', report }   # 如实告知：有工具/子智能体不响应中止
```

**顺序理由**：先 `goals.pause`（否则 idle 瞬间目标驱动又排一轮）；先中断子智能体再取消父回合（让结算消息在父回合仍处于运行态时到达并被本轮 cancel 一起清掉）；最后才判定静止。

### 2.3 继续算法（四路分流，一次点击恰好一次投递）

```
async continueSession(sessionId):
  sc = ctx.get('sessionController'); if !sc: return {ok:false, code:'unsupported', message:'当前 DSH 缺少 sessionController，无法继续'}
  ① 原生续跑待决策：ar = ctx.get('sessionAutoResume') 且 watch 缓存中该 session 为 awaiting-decision
       → ar.decide({resume:[sessionId], dismiss:[], acknowledge:[]}); return {ok:true, via:'auto-resume'}
       （之后 /stream 会显示运行中；不重复发消息）
  ② r = await sc.resolveAgent(sessionId); if r.error: return {ok:false, code:r.error.code}
       agent = r.agent（冷会话在这里按需恢复）
       if agent.status === 'running': return {ok:true, via:'already-running'}   # 幂等：已经在跑就不投
       human = countHumanPending(agent.inbox)
       if human > 0: return {ok:true, via:'queued-message'}   # 队列里已有人工消息，它自己会跑，不再追加
  ③ goals = ctx.get('goals'); g = goals?.get(agent)
       if g && g.phase === 'paused': goals.resume(agent, {id:g.id, revision:g.revision}); return {ok:true, via:'goal'}
       # 目标驱动会自己排下一轮；不再发文本
  ④ requestId = deterministicId(sessionId, anchorSeq(agent.session), 'continue')   # 锚点=当前最后事件 seq
       try:
         if isContinuableFailure(agent):      # state failed 且错误码 ∈ {EMPTY_RESPONSE, INVALID_TOOL_ARGUMENTS, MALFORMED_RESPONSE, QUOTA, RATE_LIMIT, SERVER, STREAM_CLOSED, TIMEOUT, TRANSPORT}
             await sc.prompt({requestId, sessionId, mode:'queue', content:[]}, signal)   # 原生「重试失败的那一步」
             return {ok:true, via:'native-retry'}
       catch e: if e.code !== 'session/agent-busy' or e.reason !== 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT': throw
       await sc.prompt({requestId, sessionId, mode:'queue', content:[{type:'text', text:CONTINUE_TEXT}]}, signal)
       return {ok:true, via:'text-continue'}
```

- `CONTINUE_TEXT` 沿用原文固定文案：「（会话进度插件）请继续完成上一轮被中断/失败的任务：先核对当前工作区与会话上下文，确认已完成与未完成的部分，从中断处接着做，不要重做已完成步骤；完成后按原要求给出结论。」
- **优先原生重试，但以「尝试空内容 + 捕获 `NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT` 再兜底文本」实现**，不硬编码 `CONTINUABLE_FAILURES` 集合做前置判断 —— 宿主升级换了可重试码集合时插件自动跟随，不会误判。
- 文本续做会以 `source.kind:'user'` 出现在会话记录里，是诚实的「用户点了继续」；不伪造系统来源。
- `signal`：插件级 `AbortController`（插件卸载时 abort）叠加 10s 超时。

### 2.4 幂等与去重（双击 / 重试 / 重启后重复点击）

| 场景 | 机制 |
| --- | --- |
| 双击「继续」 | 每会话互斥锁：第二次点击复用同一 Promise |
| 网络抖动、客户端重发同一请求 | `requestId` 由 `(sessionId, 最后事件 seq, 'continue')` 确定性生成；`commands.prompt` 里 `hasPromptRequest(session, requestId)` 命中即返回 `{accepted:true}`，不重复投递 |
| 投递成功后宿主重启，用户又点一次 | 新锚点 seq 已变化 → 会生成新 requestId 再续做一次；但此时 agent 已在运行或目标已 armed → 走 ②/③ 直接返回，不会再发 |
| 原生续跑与插件同时恢复 | 原生 `resume` 内部对 `agent.status==='running'` 跳过；插件对 `already-running` 不再投递 |
| 暂停/终止重复点击 | 收敛算法幂等：idle 且无队列时再点「暂停」= no-op 返回 paused；再点「终止」= 清一次空队列 |

### 2.5 不落盘任何插件自有状态

- 「已暂停 / 已终止 / 已中断 / 可继续」全部**从会话事件推导**：`turn/end` 的 `reason`（`aborted(user)` → 已暂停；`aborted(disposed|parent|hook|legacy)` / `interrupted` → 已中断；`error` / `max-tokens` → 出错 / 截断）＋ 非活会话开放尾 → 已中断。
- 好处：宿主重启、插件重载、客户端重开之后状态天然一致，没有「插件记录说暂停了、会话其实在跑」的双写不一致。
- 原生 `sessionAutoResume.watch()` 的待决策集合只放内存（它是宿主启动一次的瞬时视图，重启后由宿主重新给出）。
- 代价：暂停后宿主重启再打开，界面显示「已中断 · 可继续」而非「已暂停」——语义上等价（都是停下来等你点继续），可接受。若将来要求「暂停后宿主重启也保持暂停且不被原生 auto-resume 自动续跑」：因为暂停时已经落了 `turn/end aborted(user)`，它本就不在原生续跑候选里，无需额外持久化。

---

## 3. 兼容性矩阵（按「服务存在性探测」而非版本号硬判断）

插件只通过 `ctx.get(name)` 使用宿主公开服务，不 monkey-patch、不直接写会话日志。

| 依赖服务 | 缺失 / 旧版时的降级 | 用户可见表现 |
| --- | --- | --- |
| `sessionController`（必需） | 按钮禁用 | 悬停/内联提示「当前 DSH 版本不支持会话控制（缺少 sessionController）」 |
| `agents`（必需，取 inbox/agent 状态） | 同上 | 同上 |
| `subagents` | 暂停/终止仍执行根回合取消与队列清理，`report.degraded += 'subagents-service-unavailable'` | 提示「已暂停；但当前版本无法枚举子智能体，运行中的子智能体可能继续并稍后唤醒本会话」 |
| `goals` | 跳过目标暂停/恢复 | 若会话挂着目标，提示「目标仍在，可能自动开启下一轮」；继续时不走 goal 分支 |
| `sessionAutoResume` | 跳过 ①；重启后的会话按「已中断」走文本续做 | 继续仍可用，只是不复用原生续跑文案 |
| `subagents.listDescendants` 存在但 `interrupt` 不存在（版本错配） | 视为 subagents 不可用并降级 | 同 subagents 缺失 |

其它兼容维度：

| 维度 | 处理 |
| --- | --- |
| 宿主升级（0.3.0-rc.x → 后续） | 所有调用特征探测（`typeof svc.method === 'function'`）；`prompt` 空内容不可用时靠错误码兜底；控制路由响应带 `api:1`，客户端忽略未知字段 |
| 客户端/宿主版本错配（插件 HMR 后旧页面） | 旧客户端不认识 `terminate` 时不会发该 action；新客户端对旧宿主缺字段做默认值；`/control` 校验 `action ∈ {pause, terminate, continue}`，其它 400 |
| 多标签页 / 多窗口 | 互斥锁在宿主进程内，天然跨标签页串行；各标签页通过既有 `/stream`（1s tick + 指纹）在 1s 内同步到新状态 |
| 插件热重载 / 卸载 | 进行中的控制在 8s 内结束；卸载时 abort 插件级 AbortController；残留只可能是已投递的 prompt（幂等 requestId 防重）；重载后从事件重新推导状态 |
| 会话类型 | 只对顶层会话显示控制按钮；子智能体会话由父会话的暂停/终止统一中断；fork 出的会话是独立会话，各自控制 |
| 冷会话（未挂载） | `resolveAgent` 支持按需恢复；暂停/终止对冷会话 = 已静止，直接返回 `{ok:true, state:'idle'}`；继续会先恢复再投递 |
| 会话被删除 / 不存在 | `resolveAgent` 返回 error → 404 `{ok:false, code}`；客户端清掉按钮并提示 |
| 工具不响应 abort | 收敛超时返回 `not-quiescent` + `report`；客户端显示「未能完全停止：<原因>」，按钮恢复可点，不假装成功 |
| 并发人工输入 | 暂停检查到队列非空 → `409 queue-not-empty`（提示改用终止）；取消后 300ms 内新到的人工消息 → `resumed-by-queue`（如实显示「已因新消息继续运行」） |
| 鉴权 | `/control` 沿用宿主 `webServer` 默认 `auth:'required'`，另在 handler 内校验 `peer?.principal?.kind === 'owner'`（非 owner 403）、`method==='POST'`、`content-type: application/json`、body ≤ 4KB、`sessionId` 为非空字符串 |
| 进程级并发 | 仅支持单宿主进程内互斥（DSH 桌面端即单进程）；不支持两个宿主同时操作同一会话（现状不存在此部署） |

---

## 4. 界面与状态机

```
                 ┌──────────── 暂停（队列须为空） ────────────┐
 running ────────┤                                          ▼
   ▲             └──────────── 终止（清空队列） ────────▶ paused(aborted user) / terminated
   │                                                          │
   ├──────────── 继续（四路分流） ◀──────────────────────────┤
   │                                                          │
   └──── 出错/截断/中断/宿主重启 ──▶ failed / truncated / interrupted / paused(待办未完)
                                                              │
 delivered / ended（无未完工作）──────────────── 不显示「继续」
```

| live.state（推导） | 主按钮 | 次按钮 | 说明 |
| --- | --- | --- | --- |
| `running` | **暂停** | **终止** | 队列非空时「暂停」置灰，提示「队列有 N 条待发消息，请用终止或等其发送完」 |
| `paused`（aborted user） | **继续** | — | 已暂停 |
| `interrupted` / `failed` / `truncated` | **继续** | — | 可继续；`failed` 且可重试码时按钮文案「重试并继续」 |
| `ended` 且待办未完 | **继续** | — | 同原文 |
| `delivered` / `ended`（无未完） | — | — | 不显示继续 |

- 按钮位于 `pd-dock-actions`（收起态也显示）；点击后按钮进入 `…中` 禁用态，成功立即 `refresh()` 一次 `/live`，失败在 dock 内联 `pd-dock-ctl-err` 显示 `code + message`，3 秒后消失。
- `TurnEndTail` 同步加「继续」/「重试并继续」。
- `/control` 响应：`{ ok, action, state, via?, code?, message?, report? }`。

---

## 5. 稳定性验收用例（实现后必须逐条可复现）

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | 运行中暂停，队列为空 | 返回 paused；`/live` 在 1s 内显示 paused；之后 10s 内不出现新回合 |
| 2 | 运行中暂停，队列有 1 条人工消息 | 409 `queue-not-empty`，**不取消**，回合继续正常跑 |
| 3 | 运行中终止，队列有 2 条人工消息 + 1 条自动结算消息 | 返回 terminated；队列清空；无新回合 |
| 4 | 运行中暂停/终止，有 2 个运行中子智能体 | 两者被 `interrupt`；父会话在结算通知到达后仍保持 idle（收敛循环吸收） |
| 5 | 会话挂着 active 目标，暂停 | 目标变为 paused；不会自动排下一轮；继续时走 `goals.resume` 且只排一轮 |
| 6 | 宿主重启（回合开放尾）后点继续 | 由 `resolveAgent` 恢复并投递一次文本续做；`/live` 变 running |
| 7 | 宿主重启后会话仍在跑（原生 resume 策略已恢复） | 继续返回 `already-running`，不重复投递 |
| 8 | 原生 ask 策略下会话待决策 | 继续调用 `decide(resume:[id])`，不额外发消息 |
| 9 | 可重试错误（如 RATE_LIMIT）后继续 | 走原生空内容重试（`via:'native-retry'`），不产生多余用户消息 |
| 10 | 不可重试错误（如 CONTEXT_WINDOW_EXCEEDED）后继续 | 走文本续做（`via:'text-continue'`） |
| 11 | 连点继续 5 次 | 只投递 1 次（锁 + requestId 幂等） |
| 12 | 暂停中再点继续，再点暂停 | 状态机往复正确，每次动作收敛到预期静止态 |
| 13 | 冷会话（未挂载）点继续 | 正常恢复并续做 |
| 14 | 宿主缺 `subagents` 服务 | 暂停成功但返回 degraded，界面提示子智能体可能继续 |
| 15 | 宿主缺 `sessionController` | 按钮禁用并说明原因；不抛异常 |
| 16 | 非 owner 调用 `POST /control` | 403，不产生任何控制动作 |
| 17 | 非法 body / 超长 body / 非 POST | 400 / 413 / 405 |
| 18 | 工具不响应 abort（模拟） | 8s 后返回 `not-quiescent` + report；界面如实提示，不显示「已暂停」 |
| 19 | 暂停后并发发送一条人工消息 | 返回 `resumed-by-queue`，界面显示「已因新消息继续运行」 |
| 20 | 插件热重载后进行中的控制 | 不重复投递，重载后状态从事件正确推导 |

---

## 6. 残余风险与不承诺的事

1. **不是进程挂起**：中止是协作式的。正在执行的工具/模型请求若忽略 abort signal，要等它返回；插件如实报 `not-quiescent`，不谎称已停。
2. **子智能体 `interrupt` 是 fire-and-return**：发出后到真正停下有延迟；收敛循环用宽限窗口 + 复查覆盖绝大多数情况，极端迟到的结算仍可能在返回后把父会话唤醒——界面会通过 `/stream` 如实显示回运行中，用户可再点一次终止。
3. **文本续做依赖模型配合**：它读上下文自行接着做，不保证 100% 不重复步骤；这是 DSH 没有「回合级快照恢复」前提下的合理上限（原生续跑也是发一段文本）。
4. **队列与并发输入**：暂停不暂存队列（队列非空即拒绝暂停）；并发抢跑的人工输入视为用户想继续。
5. **宿主内部服务升级**：`subagents.interrupt`、`goals.pause`、`sessionAutoResume.decide` 目前是公开服务方法（带 `@Remote` 或运行时公开契约），但宿主大版本仍可能改签名；靠特征探测 + 缺失降级 + 第 5 节用例回归兜底。
6. 不做跨宿主/多进程分布式锁（当前部署不存在）。

---

## 7. 对原方案的修订点汇总

| 原方案 | 修订 |
| --- | --- |
| 只有暂停、继续，没有终止 | 新增「终止」：cancel `keepInbox:false` + 暂停目标 + 中断后代；界面运行中同时给暂停、终止 |
| 暂停 = 直接 `sessionController.cancel` | 改为收敛算法：目标暂停 → 中断后代 → 清自动唤醒消息 → 取消 → 等 idle → 宽限复查；**队列非空拒绝暂停** |
| 继续 = 空内容重试优先 + 文本兜底，两级 | 四级分流：原生续跑待决策 → 已在跑/队列有人工 → 目标暂停 → 原生重试 → 文本 |
| `pendingControls` 记 Promise | 保留，并补充：不同 action 并发返回 409；requestId 确定性幂等 |
| 未涉及子智能体/目标/原生续跑的交互 | 第 1、2、3 节全部补上，并列为验收用例 |
| 风险只说「不是挂起」 | 第 6 节给出 6 条残余风险与如实上报口径 |
