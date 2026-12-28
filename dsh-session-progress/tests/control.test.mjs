// DSH 会话进度插件 · 会话控制单测：POST /control 的暂停 / 终止 / 继续、参数与权限校验、并发互斥、/live 控制能力与重启中断呈现。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHub, registerRoutes } from '../index.js'
import { CONTINUE_TEXT, TERMINATE_MARKER, createControl } from '../control.js'

const BASE = '/plugins/dsh-session-progress'

function makeCtx(host = {}) {
  const routes = new Map()
  const disposers = []
  const services = Object.assign({}, host)
  const ctx = {
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    get(key) { return services[key] },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    webServer: { register(def) { routes.set(def.path, def.handler); return () => routes.delete(def.path) } },
    provide() {},
    inject(names, cb) { cb(ctx) }
  }
  return { ctx, routes, services, dispose() { for (const d of disposers.splice(0)) d() } }
}

function install(host = {}) {
  const env = makeCtx(host)
  const hub = createHub(env.ctx)
  registerRoutes(env.ctx, hub)
  return Object.assign(env, { hub })
}

function request(handler, url, { method = 'GET', body, peer } = {}) {
  return new Promise((resolve, reject) => {
    const req = { url, method }
    if (body !== undefined) req.body = body
    const res = {
      writableEnded: false, status: 200, headers: {}, body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers || {} },
      end(body) {
        this.body = body || ''
        this.writableEnded = true
        let data = null
        try { data = JSON.parse(this.body || '{}') } catch { data = null }
        resolve({ status: this.status, data })
      }
    }
    Promise.resolve(handler(req, res, peer)).catch(reject)
  })
}

const control = (env, payload, opts = {}) => request(env.routes.get(BASE + '/control'), BASE + '/control', {
  method: 'POST',
  body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  ...opts
})

function makeAgent(opts = {}) {
  const agent = {
    status: opts.status || 'running',
    session: { seq: opts.seq == null ? 10 : opts.seq },
    inbox: { nextTurn: (opts.nextTurn || []).slice(), nextStep: (opts.nextStep || []).slice() },
    cancelCalls: [],
    async cancel(cause, options) {
      agent.cancelCalls.push({ cause, options })
      if (opts.cancelDelay) await new Promise((r) => setTimeout(r, opts.cancelDelay))
      if (opts.cancelThrows) throw new Error('cancel boom')
      if (agent.status === 'running') agent.status = 'idle'
    },
    whenIdle() { return Promise.resolve() }
  }
  agent.inbox.remove = (id) => {
    for (const key of ['nextTurn', 'nextStep']) {
      const idx = agent.inbox[key].findIndex((m) => m && m.id === id)
      if (idx >= 0) { agent.inbox[key].splice(idx, 1); return true }
    }
    return false
  }
  agent.inbox.clear = async () => { agent.inbox.nextTurn = []; agent.inbox.nextStep = [] }
  return agent
}

function makeHost(opts = {}) {
  const sid = opts.sid || 'sess-control-0001'
  const agent = opts.agent || makeAgent(opts.agentOpts || {})
  const agents = new Map([[sid, agent]])
  const host = {
    sid,
    agent,
    goal: opts.goal || null,
    goalCalls: [],
    subCalls: [],
    promptCalls: [],
    decideCalls: [],
    promptImpl: opts.promptImpl || (async () => ({ accepted: true })),
    goals: {
      get() { return host.goal },
      async pause(a, ref) { host.goalCalls.push({ op: 'pause', ref }); if (host.goal) host.goal = { ...host.goal, phase: 'paused', activation: 'disarmed' } },
      async resume(a, ref) { host.goalCalls.push({ op: 'resume', ref }); if (host.goal) host.goal = { ...host.goal, phase: 'active', activation: 'armed' } },
      // 与 DSH goals.edit 契约一致：只改 objective / maxGoalRounds，phase 与 activation 保持不变。
      async edit(a, ref, patch) {
        host.goalCalls.push({ op: 'edit', ref, patch })
        if (host.editThrows) throw host.editThrows
        if (host.goal) host.goal = { ...host.goal, ...patch, revision: (Number(host.goal.revision) || 0) + 1 }
      },
      async clear(a, ref) { host.goalCalls.push({ op: 'clear', ref }); host.goal = null }
    },
    subagents: {
      async listDescendants() { return host.subRows || [] },
      async interrupt(id, cause) {
        host.subCalls.push({ id, cause })
        const row = (host.subRows || []).find((r) => r.id === id)
        if (row) row.activity = 'inactive'
      }
    },
    sessionController: {
      async resolveAgent(id) { const a = agents.get(id); return a ? { agent: a } : { error: { code: 'session/not-found', message: 'unknown session' } } },
      async prompt(req, signal) { host.promptCalls.push(req); return host.promptImpl(req, signal, host) }
    },
    agents: { get(id) { return agents.get(id) || null } },
    sessions: opts.sessions || new Map([[sid, { header: { origin: 'root' } }]])
  }
  if (opts.autoResumeView) {
    let current = opts.autoResumeView
    let wake = null
    host.watchStarts = 0
    host.sessionAutoResume = {
      async *watch(signal) {
        host.watchStarts += 1
        let sent = 0
        while (!(signal && signal.aborted)) {
          if (sent > 0) {
            const stopped = await new Promise((resolve) => {
              wake = resolve
              if (signal) signal.addEventListener('abort', () => resolve(true), { once: true })
            })
            if (stopped === true) break
          }
          sent += 1
          yield current
          if (opts.autoResumeEndAfter && sent >= opts.autoResumeEndAfter) break
        }
      },
      async decide(decision) {
        host.decideCalls.push(decision)
        const target = Array.isArray(decision.resume) && decision.resume[0]
        const outcome = typeof opts.autoResumeOnDecide === 'function'
          ? opts.autoResumeOnDecide(decision, current)
          : opts.autoResumeOnDecide
        if (!outcome || !target) return
        if (outcome === 'remove') {
          current = { ...current, items: (current.items || []).filter((it) => it.sessionId !== target) }
        } else if (outcome === 'failed') {
          current = { ...current, items: (current.items || []).map((it) => it.sessionId === target ? { ...it, status: 'failed', errorCode: 'AUTO_RESUME_RESTORE_FAILED' } : it) }
        } else {
          current = { ...current, items: (current.items || []).map((it) => it.sessionId === target ? { ...it, status: outcome } : it) }
        }
        const go = wake
        wake = null
        if (go) go()
      }
    }
  }
  return host
}

test('POST /control 参数、方法与权限校验', async () => {
  const host = makeHost()
  const env = install(host)
  try {
    const path = BASE + '/control'
    assert.equal((await request(env.routes.get(path), path, { method: 'GET' })).status, 405)
    assert.equal((await control(env, { sessionId: '', action: 'pause' })).status, 400)
    const badAction = await control(env, { sessionId: host.sid, action: 'explode' })
    assert.equal(badAction.status, 400)
    assert.equal(badAction.data.code, 'bad-request')
    assert.equal((await control(env, '{not json')).status, 400)
    const huge = await control(env, JSON.stringify({ sessionId: host.sid, action: 'pause', pad: 'x'.repeat(70000) }))
    assert.equal(huge.status, 413)
    assert.equal(huge.data.code, 'body-too-large')
    const forbidden = await control(env, { sessionId: host.sid, action: 'pause' }, { peer: { principal: { kind: 'guest' } } })
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.data.code, 'forbidden')
    assert.equal(host.agent.cancelCalls.length, 0, '被拒绝的请求不能触发任何控制动作')
    // 本机所有者放行
    const ok = await control(env, { sessionId: host.sid, action: 'pause' }, { peer: { principal: { kind: 'owner' } } })
    assert.equal(ok.status, 200)
    assert.equal(ok.data.ok, true)
  } finally { env.dispose() }
})

test('暂停：暂停目标驱动、中断子智能体、清掉唤醒消息并取消本轮', async () => {
  const wake = { id: 'm-wake', source: { kind: 'goal-round-driver' } }
  const wakeStep = { id: 'm-wake-step', source: { kind: 'goal-round-driver' } }
  const agent = makeAgent({ nextTurn: [wake], nextStep: [wakeStep] })
  const host = makeHost({ agent, goal: { id: 'goal-1', phase: 'active', revision: 3 } })
  host.subRows = [
    { id: 'child-deep', kind: 'child', activity: 'running', depth: 2 },
    { id: 'child-shallow', kind: 'child', activity: 'running', depth: 1 },
    { id: 'not-child', kind: 'root', activity: 'running', depth: 1 },
    { id: 'child-idle', kind: 'child', activity: 'inactive', depth: 1 }
  ]
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'pause' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.ok, true)
    assert.equal(r.data.state, 'stopped')
    assert.equal(r.data.via, 'pause')
    assert.equal(agent.cancelCalls.length, 1)
    assert.deepEqual(agent.cancelCalls[0].cause, { kind: 'user' })
    assert.deepEqual(agent.cancelCalls[0].options, { keepInbox: true })
    assert.equal(host.goal.phase, 'paused', '活动目标应被暂停，避免驱动自动开下一轮')
    assert.deepEqual(host.subCalls.map((c) => c.id), ['child-deep', 'child-shallow'], '只中断运行中的子智能体，先深后浅')
    assert.deepEqual(host.subCalls[0].cause, { kind: 'user' })
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, '唤醒消息必须被清掉，避免暂停后驱动又开一轮')
    assert.equal(r.data.report.goalPaused, true)
    assert.equal(r.data.report.subagentsInterrupted, 2)
    assert.equal(r.data.report.wakeMessagesCleared, 2)
    assert.equal(r.data.report.clearedQueued, 0)
  } finally { env.dispose() }
})

test('暂停：队列里已有人工待发消息时拒绝（避免保留的消息立刻重新开始）', async () => {
  const agent = makeAgent({ nextTurn: [{ id: 'm1', source: { kind: 'user' } }] })
  const host = makeHost({ agent })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'pause' })
    assert.equal(r.status, 409)
    assert.equal(r.data.code, 'queue-not-empty')
    assert.equal(agent.cancelCalls.length, 0)
  } finally { env.dispose() }
})

test('终止：hook 原因带插件标记、丢弃队列、清空待发消息', async () => {
  const agent = makeAgent({ nextTurn: [{ id: 'h1', source: { kind: 'user' } }, { id: 'w1', source: { kind: 'goal-round-driver' } }], nextStep: [{ id: 'w2', source: { kind: 'goal-round-driver' } }] })
  const host = makeHost({ agent })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'terminate' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.ok, true)
    assert.equal(r.data.state, 'terminated')
    assert.equal(agent.cancelCalls.length, 1)
    assert.deepEqual(agent.cancelCalls[0].cause, { kind: 'hook', reason: TERMINATE_MARKER })
    assert.deepEqual(agent.cancelCalls[0].options, { keepInbox: false })
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, '终止后队列必须为空')
    assert.equal(r.data.report.clearedQueued, 3)
  } finally { env.dispose() }
})

test('暂停 / 继续：子智能体会话拒绝控制', async () => {
  const host = makeHost()
  host.sessions = new Map([[host.sid, { header: { origin: 'subagent' } }]])
  const env = install(host)
  try {
    for (const action of ['pause', 'terminate', 'continue']) {
      const r = await control(env, { sessionId: host.sid, action })
      assert.equal(r.status, 409, action)
      assert.equal(r.data.code, 'subagent-session', action)
    }
    assert.equal(host.agent.cancelCalls.length, 0)
  } finally { env.dispose() }
})

test('继续：会话已在运行 → 幂等成功，不重复投递', async () => {
  const host = makeHost()
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200)
    assert.equal(r.data.via, 'already-running')
    assert.equal(host.promptCalls.length, 0)
  } finally { env.dispose() }
})

test('继续：队列里已有人工待发消息 → 等它自己发，不重复投递', async () => {
  const agent = makeAgent({ status: 'idle', nextTurn: [{ id: 'h1', source: { kind: 'user' } }] })
  const host = makeHost({ agent })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200)
    assert.equal(r.data.via, 'queued-message')
    assert.equal(host.promptCalls.length, 0)
  } finally { env.dispose() }
})

test('继续：可重试错误走原生空内容重试（content: []，mode: queue）', async () => {
  const agent = makeAgent({ status: 'idle', seq: 42 })
  const host = makeHost({ agent })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.via, 'native-retry')
    assert.equal(host.promptCalls.length, 1)
    const req = host.promptCalls[0]
    assert.equal(req.sessionId, host.sid)
    assert.equal(req.mode, 'queue')
    assert.deepEqual(req.content, [])
    assert.match(req.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  } finally { env.dispose() }
})

test('继续：不可原生重试 → 回落为一条「接着做」的普通 follow-up，内容为 CONTINUE_TEXT', async () => {
  const agent = makeAgent({ status: 'idle', seq: 7 })
  const host = makeHost({
    agent,
    promptImpl: async (req) => {
      if (Array.isArray(req.content) && req.content.length === 0) {
        const err = new Error('session/agent-busy: NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT')
        err.code = 'session/agent-busy'
        err.reason = 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT'
        throw err
      }
      return { accepted: true }
    }
  })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.via, 'text-continue')
    assert.equal(host.promptCalls.length, 2)
    assert.deepEqual(host.promptCalls[0].content, [])
    assert.deepEqual(host.promptCalls[1].content, [{ type: 'text', text: CONTINUE_TEXT }])
    assert.notEqual(host.promptCalls[1].requestId, host.promptCalls[0].requestId, '原生重试与文本回落使用独立 requestId，避免回落消息被宿主按 id 去重吞掉')
    assert.match(host.promptCalls[1].requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  } finally { env.dispose() }
})

test('继续：回落文本也失败 → 返回明确错误（agent-busy → 409）', async () => {
  const agent = makeAgent({ status: 'idle' })
  const host = makeHost({
    agent,
    promptImpl: async (req) => {
      if (req.content.length === 0) {
        const err = new Error('NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT')
        err.code = 'session/agent-busy'
        err.reason = 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT'
        throw err
      }
      const err = new Error('agent is busy with another turn')
      err.code = 'session/agent-busy'
      throw err
    }
  })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 409)
    assert.equal(r.data.ok, false)
    assert.equal(r.data.code, 'session/agent-busy')
    assert.match(r.data.message, /继续失败/)
  } finally { env.dispose() }
})

test('继续：暂停中的目标优先 resume，由目标驱动接着跑', async () => {
  const agent = makeAgent({ status: 'idle' })
  const host = makeHost({ agent, goal: { id: 'goal-2', phase: 'paused', revision: 5 } })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.via, 'goal')
    assert.deepEqual(host.goalCalls, [{ op: 'resume', ref: { id: 'goal-2', revision: 5 } }])
    assert.equal(host.promptCalls.length, 0)
    assert.equal(host.goal.phase, 'active')
  } finally { env.dispose() }
})

test('继续：原生自动续跑候选会话代为恢复（decide resume）', async () => {
  const agent = makeAgent({ status: 'idle' })
  const host = makeHost({ agent, autoResumeView: { previousRun: 'run-1', selectionLimit: 10, items: [{ sessionId: 'sess-control-0001', status: 'awaiting-decision', title: 't' }], earlierRuns: [] }, autoResumeOnDecide: 'resumed' })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.via, 'auto-resume')
    assert.deepEqual(host.decideCalls, [{ resume: ['sess-control-0001'], dismiss: [], acknowledge: [] }])
    assert.equal(host.promptCalls.length, 0)
  } finally { env.dispose() }
})

test('继续：宿主 watch 流自然结束后会重新订阅自动续跑（不会永久失效）', async () => {
  const agent = makeAgent({ status: 'idle', seq: 10 })
  const host = makeHost({
    agent,
    autoResumeView: { previousRun: 'run-1', selectionLimit: 10, items: [{ sessionId: 'sess-control-0001', status: 'awaiting-decision', title: 't' }], earlierRuns: [] },
    autoResumeEndAfter: 2,
    autoResumeOnDecide: () => { host.agent.status = 'running'; return 'resumed' }
  })
  const env = install(host)
  try {
    const first = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(first.status, 200, JSON.stringify(first.data))
    assert.equal(first.data.via, 'auto-resume')
    assert.equal(host.watchStarts, 1)
    await new Promise((r) => setTimeout(r, 30))
    host.agent.status = 'idle'
    const second = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(second.status, 200, JSON.stringify(second.data))
    assert.equal(host.watchStarts, 2, 'watch 流自然结束后，下一次继续必须重新订阅')
  } finally { env.dispose() }
})

test('继续：宿主自动续跑直接丢弃（finished/removed）时回落普通 follow-up，不能假装成功', async () => {
  const agent = makeAgent({ status: 'idle', seq: 12 })
  const host = makeHost({
    agent,
    autoResumeView: { previousRun: 'run-1', selectionLimit: 10, items: [{ sessionId: 'sess-control-0001', status: 'awaiting-decision', title: 't' }], earlierRuns: [] },
    autoResumeOnDecide: 'remove',
    promptImpl: async (req) => {
      if (Array.isArray(req.content) && req.content.length === 0) {
        const err = new Error('NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT')
        err.code = 'session/agent-busy'
        err.reason = 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT'
        throw err
      }
      return { accepted: true }
    }
  })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(host.decideCalls.length, 1, '仍会先请求宿主自动恢复')
    assert.equal(r.data.via, 'text-continue', '宿主未真正恢复时必须回落为普通 follow-up')
    assert.equal(host.promptCalls.length, 2)
    assert.deepEqual(host.promptCalls[1].content, [{ type: 'text', text: CONTINUE_TEXT }])
  } finally { env.dispose() }
})

test('继续：宿主自动续跑失败状态（failed）时回落普通 follow-up，并记录降级', async () => {
  const agent = makeAgent({ status: 'idle', seq: 4 })
  const host = makeHost({
    agent,
    autoResumeView: { previousRun: 'run-1', selectionLimit: 10, items: [{ sessionId: 'sess-control-0001', status: 'awaiting-decision', title: 't' }], earlierRuns: [] },
    autoResumeOnDecide: 'failed'
  })
  const env = install(host)
  try {
    const r = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.via, 'native-retry')
    assert.equal(host.decideCalls.length, 1)
    assert.ok(r.data.report.degraded.includes('auto-resume-restore-failed'))
    assert.equal(host.promptCalls.length, 1)
    assert.deepEqual(host.promptCalls[0].content, [])
  } finally { env.dispose() }
})

test('并发互斥：同会话同动作复用同一结果，异动作返回 409 pending', async () => {
  const agent = makeAgent({ cancelDelay: 80 })
  const host = makeHost({ agent })
  const env = install(host)
  try {
    const p1 = control(env, { sessionId: host.sid, action: 'pause' })
    await new Promise((r) => setTimeout(r, 15))
    const p2 = control(env, { sessionId: host.sid, action: 'pause' })
    const p3 = control(env, { sessionId: host.sid, action: 'terminate' })
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.deepEqual(r1.data.report, r2.data.report, '同动作并发应复用同一个 Promise 的结果')
    assert.equal(r3.status, 409)
    assert.equal(r3.data.code, 'pending')
    assert.equal(agent.cancelCalls.length, 1, '互斥期间只允许真正执行一次控制')
    // 锁释放后可以继续操作
    const after = await control(env, { sessionId: host.sid, action: 'continue' })
    assert.equal(after.status, 200)
  } finally { env.dispose() }
})

test('/live 返回控制能力：运行中可暂停/终止；人工待发消息使暂停不可用', async () => {
  const T = Date.now()
  const events = [
    { type: 'turn/start', data: { turn: 1 }, time: T - 1000 },
    { type: 'user/message', data: { content: [{ type: 'text', text: '做一个功能' }] }, time: T - 900 },
    { type: 'step/start', data: {}, time: T - 800 }
  ]
  const live = { snapshotEvents: () => events }
  const agent = makeAgent({ status: 'running' })
  const host = makeHost({ agent, sessions: new Map([['sess-control-0001', live]]) })
  const env = install(host)
  try {
    const r = await request(env.routes.get(BASE + '/live'), BASE + '/live?sessionId=sess-control-0001')
    assert.equal(r.status, 200)
    assert.equal(r.data.live.state, 'running')
    assert.equal(r.data.control.canPause, true)
    assert.equal(r.data.control.canTerminate, true)
    assert.equal(r.data.control.canContinue, false)
    agent.inbox.nextTurn.push({ id: 'h1', source: { kind: 'user' } })
    const r2 = await request(env.routes.get(BASE + '/live'), BASE + '/live?sessionId=sess-control-0001')
    assert.equal(r2.data.control.canPause, false, '队列里有人工待发消息时暂停不可用')
    assert.equal(r2.data.control.canTerminate, true)
    assert.equal(r2.data.control.pendingHuman, 1)
  } finally { env.dispose() }
})

test('重启中断：宿主控制面存在而 agent 已空闲时，遗留的 running 事件按「已中断 / HOST_RESTARTED」呈现并给出继续能力', async () => {
  const T = Date.now()
  const events = [
    { type: 'turn/start', data: { turn: 1 }, time: T - 1000 },
    { type: 'user/message', data: { content: [{ type: 'text', text: '做一个功能' }] }, time: T - 900 },
    { type: 'step/start', data: {}, time: T - 800 }
  ]
  const live = { snapshotEvents: () => events }
  const agent = makeAgent({ status: 'idle' })
  const host = makeHost({ agent, sessions: new Map([['sess-control-0001', live]]) })
  const env = install(host)
  try {
    const r = await request(env.routes.get(BASE + '/live'), BASE + '/live?sessionId=sess-control-0001')
    assert.equal(r.status, 200)
    assert.equal(r.data.live.state, 'interrupted')
    assert.equal(r.data.live.stateLabel, '已中断')
    assert.equal(r.data.live.diagnosis.code, 'HOST_RESTARTED')
    assert.equal(r.data.live.diagnosis.verdict, '可继续')
    assert.equal(r.data.control.canContinue, true)
    assert.equal(r.data.control.canPause, false)
    assert.equal(r.data.control.canTerminate, false)
  } finally { env.dispose() }
})

test('createControl：无任何宿主服务时 describe 仍安全，handle 返回明确错误', async () => {
  const env = makeCtx({})
  const hub = createHub(env.ctx)
  const c = createControl(env.ctx, hub)
  const d = c.describe('sess-x', { state: 'failed' })
  assert.equal(d.available, true)
  assert.equal(d.canContinue, true)
  const r = await c.handle('sess-x', 'continue')
  assert.equal(r.ok, false)
  assert.equal(r.status, 404)
  assert.equal(r.code, 'session/not-found')
  const bad = await c.handle('sess-x', 'nope')
  assert.equal(bad.status, 400)
  c.dispose()
})

test('POST /control 目标动作：goal-edit 只改目标字段并保留阶段，长中文目标可通过请求体上限，暂停/恢复/清除按真实 goals 契约映射', async () => {
  const goal = { id: 'goal-http-1', revision: 7, objective: '旧目标', phase: 'paused', activation: 'disarmed', maxGoalRounds: 4, roundsStarted: 2 }
  const host = makeHost({ goal })
  const env = install(host)
  try {
    // 约 16000 个汉字（UTF-8 约 48KB）：旧的 32768 字节上限会在 HTTP 层直接 413，到不了 goals.edit
    const longObjective = '长'.repeat(15999)
    const edited = await control(env, { sessionId: host.sid, action: 'goal-edit', objective: longObjective, maxGoalRounds: 8 })
    assert.equal(edited.status, 200)
    assert.equal(edited.data.ok, true)
    assert.equal(edited.data.action, 'goal-edit')
    assert.equal(host.goal.objective.length, 15999)
    assert.equal(host.goal.maxGoalRounds, 8)
    assert.equal(host.goal.phase, 'paused', '编辑目标不改变阶段与激活状态，恢复由单独的 goal-resume 承担')
    assert.equal(host.goal.activation, 'disarmed')
    const editCall = host.goalCalls[host.goalCalls.length - 1]
    assert.equal(editCall.op, 'edit')
    assert.deepEqual(editCall.ref, { id: 'goal-http-1', revision: 7 })
    assert.deepEqual(editCall.patch, { objective: longObjective, maxGoalRounds: 8 })
    assert.equal(edited.data.goal.objective, longObjective)
    assert.equal(edited.data.goal.exhausted, false)
    assert.equal(edited.data.goal.canResume, true)
    // 校验与不改动
    assert.equal((await control(env, { sessionId: host.sid, action: 'goal-edit', maxGoalRounds: 0 })).data.code, 'GOAL_INVALID_MAX_ROUNDS')
    assert.equal((await control(env, { sessionId: host.sid, action: 'goal-edit', maxGoalRounds: true })).data.code, 'GOAL_INVALID_MAX_ROUNDS')
    assert.equal((await control(env, { sessionId: host.sid, action: 'goal-edit', maxGoalRounds: [8] })).data.code, 'GOAL_INVALID_MAX_ROUNDS')
    assert.equal((await control(env, { sessionId: host.sid, action: 'goal-edit', objective: '   ' })).data.code, 'GOAL_INVALID_OBJECTIVE')
    assert.equal((await control(env, { sessionId: host.sid, action: 'goal-edit', objective: '长'.repeat(16001) })).data.code, 'GOAL_INVALID_OBJECTIVE')
    const noChange = await control(env, { sessionId: host.sid, action: 'goal-edit', maxGoalRounds: 8 })
    assert.equal(noChange.status, 400)
    assert.equal(noChange.data.code, 'GOAL_INVALID_EDIT')
    // 恢复：把 paused 目标解回 active/armed；已 armed 再恢复是幂等的
    const resumed = await control(env, { sessionId: host.sid, action: 'goal-resume' })
    assert.equal(resumed.status, 200)
    assert.equal(resumed.data.goal.phase, 'active')
    assert.equal(resumed.data.goal.activation, 'armed')
    const again = await control(env, { sessionId: host.sid, action: 'goal-resume' })
    assert.equal(again.status, 200)
    assert.equal(again.data.detail, 'already-armed')
    assert.equal(host.goalCalls.filter((c) => c.op === 'resume').length, 1)
    // 暂停 → paused；已暂停再暂停幂等，不再调用宿主
    assert.equal((await control(env, { sessionId: host.sid, action: 'goal-pause' })).data.goal.phase, 'paused')
    assert.equal((await control(env, { sessionId: host.sid, action: 'goal-pause' })).status, 200)
    assert.equal(host.goalCalls.filter((c) => c.op === 'pause').length, 1)
    // 宿主的 transition 错误透传为可行动的中文文案
    host.editThrows = Object.assign(new Error('exhausted: increase maxGoalRounds before resuming'), { code: 'GOAL_INVALID_TRANSITION' })
    const failed = await control(env, { sessionId: host.sid, action: 'goal-edit', maxGoalRounds: 9 })
    assert.equal(failed.status, 409)
    assert.equal(failed.data.code, 'GOAL_INVALID_TRANSITION')
    assert.match(failed.data.message, /目标操作失败：目标的轮次预算已用尽，请先调高最大轮次再恢复/)
    host.editThrows = null
    // 清除目标
    const cleared = await control(env, { sessionId: host.sid, action: 'goal-clear' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.data.goal, null)
    const missing = await control(env, { sessionId: host.sid, action: 'goal-pause' })
    assert.equal(missing.status, 404)
    assert.equal(missing.data.code, 'goal-not-found')
    const noAgent = await control(env, { sessionId: 'sess-unknown', action: 'goal-pause' })
    assert.equal(noAgent.status, 404)
    assert.equal(noAgent.data.code, 'goal-no-live-agent')
  } finally { env.dispose() }
})
