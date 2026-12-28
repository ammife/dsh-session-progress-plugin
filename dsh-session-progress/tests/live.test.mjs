// DSH 会话进度插件 · Host 侧单测：服务注册、/live 本轮实况（不依赖外部任务数据）、/turn 轮次摘要、子智能体合并、SSE 推送。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { createHub, registerRoutes, apply } from '../index.js'

function makeCtx(host = {}) {
  const routes = new Map()
  const disposers = []
  const provided = {}
  const services = Object.assign({}, host)
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    get(key) { return services[key] },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    webServer: { register(def) { routes.set(def.path, def.handler); return () => routes.delete(def.path) } },
    provide(name, value) { provided[name] = value },
    inject(names, cb) { cb(ctx) }
  }
  return { ctx, routes, provided, dispose() { for (const d of disposers.splice(0)) d() } }
}

function installRoutes(host = {}) {
  const env = makeCtx(host)
  const hub = createHub(env.ctx)
  registerRoutes(env.ctx, hub)
  return Object.assign(env, { hub })
}

function request(handler, url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = { url, method }
    const res = {
      writableEnded: false, status: 200, headers: {}, body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers || {} },
      end(body) {
        this.body = body || ''
        this.writableEnded = true
        resolve({ status: this.status, headers: this.headers, data: JSON.parse(this.body || '{}') })
      }
    }
    Promise.resolve(handler(req, res)).catch(reject)
  })
}

const getPath = (routes, path, method = 'GET') => {
  const pathname = path.split('?')[0]
  const handler = routes.get(pathname)
  assert.ok(handler, '缺少路由 ' + pathname)
  return request(handler, path, method)
}

test('apply：注册 sessionProgress 服务与 /live、/turn、/stream、/control 四条 HTTP 路由', () => {
  const env = makeCtx({})
  apply(env.ctx)
  const api = env.provided.sessionProgress
  assert.ok(api && typeof api === 'object', '应通过 ctx.provide 提供 sessionProgress 服务')
  for (const fn of ['live', 'liveWithAgents', 'refreshChildIndex', 'readEvents', 'warm', 'turnSummary']) {
    assert.equal(typeof api[fn], 'function', 'sessionProgress 缺少方法 ' + fn)
  }
  assert.deepEqual([...env.routes.keys()].sort(), [
    '/plugins/dsh-session-progress/control',
    '/plugins/dsh-session-progress/live',
    '/plugins/dsh-session-progress/stream',
    '/plugins/dsh-session-progress/turn'
  ])
  env.dispose()
  assert.equal(env.routes.size, 0, '注销后路由应全部移除')
})

test('/live：返回真实会话本轮实况（独立版，不依赖任务浮层或观察者）；缺 sessionId 返回 400', async () => {
  const T = Date.parse('2026-12-25T12:00:00.000Z')
  const events = [
    { type: 'turn/start', data: { turn: 1 }, time: T },
    { type: 'user/message', data: { content: [{ type: 'text', text: '帮我实现登录' }] }, time: T + 100 },
    { type: 'tool/call', data: { name: 'write', arguments: '{"path":"login.js"}' }, time: T + 200 },
    { type: 'todo/write', data: { todos: [{ content: '写实现', status: 'completed' }, { content: '补测试', status: 'in_progress' }] }, time: T + 300 },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: T + 5000 }
  ]
  const liveSession = { snapshotEvents: () => events }
  const env = installRoutes({ sessions: new Map([['root-A', liveSession]]) })
  try {
    const r = await getPath(env.routes, '/plugins/dsh-session-progress/live?sessionId=root-A')
    assert.equal(r.status, 200)
    assert.equal(r.headers['x-content-type-options'], 'nosniff', 'JSON 响应应带 nosniff 防护头')
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.equal(r.data.ok, true)
    assert.equal(r.data.sessionId, 'root-A')
    assert.ok(r.data.live && typeof r.data.live === 'object', '应带实况摘要')
    assert.equal(r.data.live.state, 'paused', '本轮已收口但待办未全部完成：进入「待继续」，不冒充已完成')
    assert.equal(r.data.live.percent, 75, '1 项已完成 + 1 项进行中折算 0.5，共 2 项 = 75%')
    assert.equal(r.data.title, r.data.live.title || '', '标题直接来自实况，不依赖外部任务')
    assert.ok(!('task' in r.data), '只返回 live 摘要，不返回任何外部任务面板数据')

    // 没有实况的会话仍正常返回 200，live 为 null，不抛错
    const none = await getPath(env.routes, '/plugins/dsh-session-progress/live?sessionId=ghost-session')
    assert.equal(none.status, 200)
    assert.equal(none.data.ok, true)
    assert.equal(none.data.live, null)

    // 参数与请求方法校验
    assert.equal((await getPath(env.routes, '/plugins/dsh-session-progress/live')).status, 400)
    assert.equal((await getPath(env.routes, '/plugins/dsh-session-progress/live?sessionId=root-A', 'POST')).status, 405)
  } finally {
    env.dispose()
  }
})

test('/live 子智能体合并：本轮创建的子智能体汇总进 agents 并把剩余用时合并进父会话 ETA；历史子智能体不计入', async () => {
  const T = Date.now()
  const oldHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-sp-live-'))
  process.env.DSH_HOME = home
  const ws = join(home, 'sessions', '--ws--')
  const writeSession = (sid, lines) => {
    const dir = join(ws, sid)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')))
  }
  const z = (type, data, time) => ({ type, data, time })
  const parentSid = 'session-parent-0001'
  writeSession(parentSid, [
    { type: 'session', version: 4, id: parentSid, createdAt: T - 100000, cwd: 'I:\\demo', origin: 'root', isSeeded: false },
    z('turn/start', { turn: 1 }, T - 60000),
    z('user/message', { content: '请实现登录功能，并让子智能体并行改造' }, T - 59000),
    z('todo/write', { todos: [{ content: '写登录实现', status: 'in_progress' }, { content: '补齐单元测试', status: 'pending' }] }, T - 58000),
    z('step/start', {}, T - 57000),
  ])
  // 本轮创建的子智能体：首行 session 带 parentSession / origin:'subagent'，第二行 subagent/descriptor 带角色名
  const childSid = 'child-active-0001'
  const childLines = [
    { type: 'session', version: 4, id: childSid, createdAt: T - 30000, cwd: 'I:\\demo', parentSession: parentSid, origin: 'subagent', delegationDepth: 1 },
    z('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'AI 工程师' }, T - 30000),
    z('turn/start', { turn: 1 }, T - 30000),
    z('user/message', { content: '实现登录接口' }, T - 29000),
    z('todo/write', { todos: [{ content: '实现登录逻辑', status: 'in_progress' }, { content: '补单测', status: 'pending' }] }, T - 28000),
    z('step/start', {}, T - 27000),
  ]
  writeSession(childSid, childLines)
  // 上一轮创建的子智能体：不该混进本轮
  writeSession('child-old-0001', [
    { type: 'session', version: 4, id: 'child-old-0001', createdAt: T - 200000, parentSession: parentSid, origin: 'subagent', delegationDepth: 1 },
    z('subagent/descriptor', { label: '旧子智能体' }, T - 200000),
    z('turn/start', { turn: 1 }, T - 200000),
    z('step/start', {}, T - 199000),
  ])
  const env = installRoutes({})
  try {
    const base = env.hub.readActivity(parentSid)
    assert.ok(base && base.state === 'running')
    assert.ok(typeof base.etaMs === 'number' && base.etaMs > 0, '父会话本身的计划 ETA 应为正数')
    const live = await env.hub.liveWithAgents(parentSid)
    assert.equal(live.agents.length, 1, '只统计本轮创建的子智能体')
    assert.equal(live.agents[0].label, 'AI 工程师', '角色名来自子会话的 subagent/descriptor')
    assert.equal(live.agents[0].active, true)
    assert.equal(live.agentTotal, 1)
    assert.equal(live.agentActive, 1)
    assert.ok(live.complexity.factors.some((f) => f.includes('委派 1 个子智能体')), '子智能体数量计入复杂度：' + JSON.stringify(live.complexity.factors))
    assert.ok(live.etaMs > base.etaMs, '运行中子智能体的剩余用时应合并进父会话 ETA：base=' + base.etaMs + ' merged=' + live.etaMs)
    assert.match(live.etaBasisLabel, /1 个运行中的子智能体剩余用时/)
    // /live 路由也带合并结果
    const r = await getPath(env.routes, '/plugins/dsh-session-progress/live?sessionId=' + parentSid)
    assert.equal(r.status, 200)
    assert.equal(r.data.live.agentTotal, 1)
    assert.equal(r.data.live.agents[0].label, 'AI 工程师')
    assert.ok(r.data.live.etaMs > base.etaMs)
    // 子智能体结束后：不再追加剩余用时，但仍显示在 agents 列表里（active=false）
    await new Promise((res) => setTimeout(res, 20))
    writeSession(childSid, childLines.concat([z('turn/end', { turn: 1, reason: { kind: 'completed' } }, T - 5000)]))
    const after = await env.hub.liveWithAgents(parentSid)
    assert.equal(after.agents.length, 1)
    assert.equal(after.agents[0].active, false)
    assert.equal(after.agentActive, 0)
    assert.equal(after.etaBasisLabel.includes('子智能体'), false, '子智能体结束后不再追加其剩余用时')
    assert.ok(after.etaMs < live.etaMs, '结束后合并的额外用时消失')
  } finally {
    env.dispose()
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('HTTP 路由 /turn：按轮次给出该轮自己的实况（待办完成度、结束状态、用时），找不到的轮次返回 found:false', async () => {
  const T = Date.parse('2026-12-25T12:00:00.000Z')
  const events = [
    { type: 'turn/start', data: { turn: 1 }, time: T },
    { type: 'user/message', data: { content: [{ type: 'text', text: '修一下登录' }] }, time: T + 1000 },
    { type: 'step/start', data: {}, time: T + 1100 },
    { type: 'tool/call', data: { name: 'read', arguments: '{"path":"login.js"}' }, time: T + 1200 },
    { type: 'todo/write', data: { todos: [{ content: '定位问题', status: 'completed' }, { content: '修复登录', status: 'in_progress' }, { content: '补测试', status: 'pending' }] }, time: T + 1300 },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '本轮定位完成，等你确认修复方案。' }] } }, time: T + 60000 },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: T + 61000 },
    { type: 'turn/start', data: { turn: 2 }, time: T + 120000 },
    { type: 'user/message', data: { content: [{ type: 'text', text: '直接修' }] }, time: T + 120100 },
    { type: 'tool/call', data: { name: 'edit', arguments: '{"path":"login.js"}' }, time: T + 120200 },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { message: 'boom: provider down' } } }, time: T + 125000 }
  ]
  const env = installRoutes({ sessions: new Map([['root-A', { snapshotEvents: () => events }]]) })
  try {
    const t1 = (await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=root-A&turn=1')).data
    assert.equal(t1.ok, true)
    assert.equal(t1.found, true)
    assert.equal(t1.turn, 1)
    assert.equal(t1.summary.turnNo, 1)
    assert.equal(t1.summary.state, 'paused')
    assert.equal(t1.summary.stateLabel, '待继续')
    assert.equal(t1.summary.phaseLabel, '待继续')
    // 本轮正常收口但真实待办还有未完成项：进入「待继续」，保留真实待办完成度，不把整轮硬抬到 100%。
    assert.equal(t1.summary.percent, 50)
    assert.equal(t1.summary.progressBasis, 'todo')
    assert.equal(t1.summary.todoStale, false)
    assert.equal(t1.summary.todoTotal, 3)
    assert.equal(t1.summary.todoDone, 1)
    assert.equal(t1.summary.todoNow, '修复登录', '待继续的轮次保留当前未完成待办，等下一轮接着做')
    assert.deepEqual(t1.summary.line.nodes.map((n) => n.state), ['done', 'current', 'pending'])
    assert.equal(t1.summary.line.stale, false)
    assert.equal(t1.summary.turnToolCalls, 1)
    assert.equal(t1.summary.turnDurationMs, 61000)
    assert.equal(t1.summary.lastTurnEnd, 'completed')
    assert.equal(t1.summary.lastUserText, '修一下登录')
    assert.equal(t1.summary.evidence.code, false, '第 1 轮只读了代码，第 2 轮的改动不能算进第 1 轮')
    assert.equal(t1.summary.lastAssistantText, '本轮定位完成，等你确认修复方案。')

    const t2 = (await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=root-A&turn=2')).data
    assert.equal(t2.found, true)
    assert.equal(t2.summary.turnNo, 2)
    assert.equal(t2.summary.state, 'failed')
    assert.equal(t2.summary.stateLabel, '本轮失败')
    assert.equal(t2.summary.endKind, 'error')
    assert.equal(t2.summary.endError, 'boom: provider down')
    assert.equal(t2.summary.phase, 'coding')
    assert.equal(t2.summary.evidence.code, true)
    assert.equal(t2.summary.percent, 40, '没有待办时按阶段粗估，出错停在编码实现阶段不冒充完成')
    assert.equal(t2.summary.progressBasis, 'stage')

    // 未知会话 id 不会被子会话解析器「猜」成父会话，直接 found:false（独立版不再注册解析器）
    const sub = (await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=sub-A1&turn=1')).data
    assert.equal(sub.ok, true)
    assert.equal(sub.found, false)
    assert.equal(sub.summary, null)

    const missing = (await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=root-A&turn=9')).data
    assert.equal(missing.ok, true)
    assert.equal(missing.found, false)
    assert.equal(missing.summary, null)

    // 没有任何事件（未知会话）：返回 found:false 而不是 500
    const unknown = (await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=root-C&turn=1')).data
    assert.equal(unknown.ok, true)
    assert.equal(unknown.found, false)

    // 参数校验
    assert.equal((await getPath(env.routes, '/plugins/dsh-session-progress/turn?turn=1')).status, 400)
    assert.equal((await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=root-A&turn=0')).status, 400)
    assert.equal((await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=root-A&turn=abc')).status, 400)
    assert.equal((await getPath(env.routes, '/plugins/dsh-session-progress/turn?sessionId=root-A&turn=1', 'POST')).status, 405)
  } finally {
    env.dispose()
  }
})

test('SSE /stream：建立连接立即发送 retry 与 hello 事件，客户端断开后停止定时器', async () => {
  const env = installRoutes()
  const handler = env.routes.get('/plugins/dsh-session-progress/stream')
  assert.equal(typeof handler, 'function')
  let closeCb = null
  const res = {
    status: 200, headers: {}, chunks: [], ended: false,
    writeHead(status, headers) { this.status = status; this.headers = headers || {} },
    write(chunk) { this.chunks.push(String(chunk)); return true },
    end() { this.ended = true },
    on(event, cb) { if (event === 'close') closeCb = cb },
  }
  const req = { url: '/plugins/dsh-session-progress/stream?sessionId=ghost-stream', method: 'GET', on() {} }
  await handler(req, res)
  await new Promise((r) => setTimeout(r, 120))
  try {
    assert.equal(res.status, 200)
    assert.match(res.headers['content-type'], /text\/event-stream/)
    assert.equal(res.headers['cache-control'], 'no-cache, no-transform')
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    const text = res.chunks.join('')
    assert.match(text, /retry: 3000/)
    assert.match(text, /event: hello/)
    assert.ok(closeCb, '应注册 close 监听')
  } finally {
    if (closeCb) closeCb()
  }
  assert.equal(res.ended, true)
  // 缺 sessionId 时返回 400
  const bad = await getPath(env.routes, '/plugins/dsh-session-progress/stream')
  assert.equal(bad.status, 400)
  env.dispose()
})

test('缓存有界：历史会话超过事件/实况缓存上限后仍能正确读取（最旧条目被淘汰，再次访问自动重解析）', async () => {
  const oldHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-sp-cache-'))
  process.env.DSH_HOME = home
  const env = installRoutes()
  try {
    const ws = join(home, 'sessions', '--ws--')
    const T = Date.now()
    const sids = []
    for (let i = 0; i < 70; i += 1) {
      const sid = 'session-cache-' + String(i).padStart(4, '0')
      sids.push(sid)
      const dir = join(ws, sid)
      mkdirSync(dir, { recursive: true })
      const lines = [
        { type: 'session', version: 4, id: sid, createdAt: T - 100000 + i, cwd: 'I:\\demo', origin: 'root', isSeeded: false },
        { type: 'turn/start', data: { turn: 1 }, time: T - 60000 + i },
        { type: 'user/message', data: { content: '缓存测试会话 ' + i }, time: T - 59000 + i },
        { type: 'step/start', data: {}, time: T - 57000 + i },
      ]
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')))
    }
    for (const sid of sids) {
      const a = env.hub.readActivity(sid)
      assert.ok(a && typeof a === 'object', '应能读取历史会话 ' + sid)
      assert.equal(a.state, 'running', sid + ' 的实况状态应为 running')
    }
    // 最旧的会话已从缓存淘汰：再次读取应重新解压并得到一致结果
    for (const idx of [0, 35, 69]) {
      const again = env.hub.readActivity(sids[idx])
      assert.ok(again && typeof again === 'object', '淘汰后重读仍应成功：' + sids[idx])
      assert.equal(again.state, 'running')
    }
  } finally {
    env.dispose()
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  }
})
