// 对话页独立进度条测试（dsh-session-progress-plugin）：读取真实 client.js，用假 React 运行时渲染 SessionProgressDock，
// 验证「点击会话 → GET /live 取本插件自己的会话实况 → 进度条渲染 → 轮询刷新 → 卸载清理」的全链路行为。
// 进度条不依赖任何任务浮层或其他插件：/live 响应只有 { ok, sessionId, title, live }。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = readFileSync(join(here, '..', 'client.js'), 'utf8')

/** 假 React：支持 createElement / useState / useRef / useEffect 的最小 hook 运行时。 */
function createRuntime() {
  let ctx = null
  // 画布记录器：只有动效皮肤渲染 <canvas ref> 时才会被创建；记录 2D 绘制调用，供测试断言真的画了东西。
  const canvasState = { calls: [], canvases: [] }
  function makeFakeCanvas() {
    const g = { addColorStop() {} }
    const c = {
      fillStyle: '', strokeStyle: '', lineWidth: 1, globalCompositeOperation: 'source-over',
      clearRect() { canvasState.calls.push('clearRect') },
      save() { canvasState.calls.push('save') },
      restore() { canvasState.calls.push('restore') },
      fillRect() { canvasState.calls.push('fillRect') },
      beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
      translate() {}, rotate() {}, arc() {}, ellipse() {},
      fill() { canvasState.calls.push('fill') },
      stroke() { canvasState.calls.push('stroke') },
      createLinearGradient() { canvasState.calls.push('linear'); return g },
      createRadialGradient() { canvasState.calls.push('radial'); return g },
      setTransform() { canvasState.calls.push('setTransform') }
    }
    const canvas = {
      width: 0, height: 0, clientWidth: 720, clientHeight: 132,
      getBoundingClientRect() { return { width: 720, height: 132, left: 0, top: 0 } },
      getContext(kind) { return kind === '2d' ? c : null }
    }
    canvasState.canvases.push(canvas)
    return canvas
  }
  const React = {
    createElement(type, props, ...children) {
      const p = Object.assign({}, props || {})
      if (children.length === 1) p.children = children[0]
      else if (children.length > 1) p.children = children
      if (type === 'canvas' && p.ref && typeof p.ref === 'object') p.ref.current = makeFakeCanvas()
      return { type, props: p, children }
    },
    useState(initial) {
      const rt = ctx
      const i = rt.hookIndex++
      if (!(i in rt.states)) rt.states[i] = typeof initial === 'function' ? initial() : initial
      return [rt.states[i], (v) => {
        rt.states[i] = typeof v === 'function' ? v(rt.states[i]) : v
        rt.schedule()
      }]
    },
    useRef(initial) {
      const rt = ctx
      const i = rt.hookIndex++
      if (!(i in rt.refs)) rt.refs[i] = { current: initial }
      return rt.refs[i]
    },
    useEffect(fn, deps) {
      const rt = ctx
      const i = rt.hookIndex++
      rt.pending.push({ i, fn, deps })
    }
  }
  return { React, canvasState, bind(next) { ctx = next } }
}

function mount(kit, component, props) {
  const rt = {
    hookIndex: 0,
    states: [],
    refs: [],
    effectSlots: [],
    pending: [],
    tree: null,
    scheduled: false,
    unmounted: false,
    schedule() {
      if (rt.scheduled || rt.unmounted) return
      rt.scheduled = true
      queueMicrotask(() => {
        rt.scheduled = false
        if (!rt.unmounted) rt.render()
      })
    },
    render() {
      kit.bind(rt)
      rt.hookIndex = 0
      rt.pending = []
      rt.tree = component(rt.props)
      // 提交 effect：deps 变化才重跑
      for (const e of rt.pending) {
        const prev = rt.effectSlots[e.i]
        const changed = !prev || e.deps === undefined || e.deps.length !== prev.deps.length ||
          e.deps.some((d, k) => !Object.is(d, prev.deps[k]))
        if (!changed) continue
        if (prev && typeof prev.cleanup === 'function') prev.cleanup()
        const slot = { deps: e.deps, cleanup: null }
        rt.effectSlots[e.i] = slot
        const cleanup = e.fn()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    },
    unmount() {
      rt.unmounted = true
      for (const s of rt.effectSlots) if (s && typeof s.cleanup === 'function') s.cleanup()
    }
  }
  rt.props = props
  rt.render()
  return rt
}

function flush(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function find(tree, pred) {
  if (!tree || typeof tree !== 'object') return null
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const hit = find(item, pred)
      if (hit) return hit
    }
    return null
  }
  if (pred(tree)) return tree
  const kids = tree.children || (tree.props && tree.props.children) || []
  const arr = Array.isArray(kids) ? kids : [kids]
  for (const k of arr) {
    const hit = find(k, pred)
    if (hit) return hit
  }
  return null
}

function textOf(tree) {
  if (tree == null || tree === true || tree === false) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  const kids = tree.children || []
  return kids.map(textOf).join('')
}

function loadPlugin(fetchImpl, timers, storage, docEl, extras) {
  let captured = null
  const createdStyles = []
  const docListeners = new Map()
  const doc = {
    visibilityState: 'visible',
    baseURI: 'http://127.0.0.1:50010/conversation/abc',
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn) },
    removeEventListener(type, fn) { if (docListeners.has(type)) docListeners.get(type).delete(fn) },
    getElementById() { return null },
    createElement() { const el = { textContent: '', parentNode: null }; createdStyles.push(el); return el },
    head: { appendChild(el) { el.parentNode = { removeChild(node) { if (node === el) el.removed = true } } } }
  }
  if (docEl) doc.documentElement = docEl
  function fireDoc(type) {
    const set = docListeners.get(type)
    if (!set) return
    for (const fn of Array.from(set)) fn({ type })
  }
  const intervals = []
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { captured = def } } },
    document: doc,
    fetch: fetchImpl,
    setInterval(fn, ms) { const id = intervals.length + 1; intervals.push({ id, fn, ms, cleared: false }); return id },
    clearInterval(id) { const t = intervals.find((x) => x.id === id); if (t) t.cleared = true },
    console, URL, Promise, setTimeout, clearTimeout, queueMicrotask,
    JSON, Math, String, Object, Array, Number, isNaN, parseInt, parseFloat, encodeURIComponent, Date, Error, RegExp, Boolean, Symbol, Map, Set
  }
  if (storage) sandbox.window.localStorage = storage
  sandbox.window.document = doc
  if (extras) {
    for (const key of ['requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia', 'devicePixelRatio', 'addEventListener', 'removeEventListener']) {
      if (extras[key] !== undefined) sandbox.window[key] = extras[key]
    }
    for (const key of ['IntersectionObserver', 'ResizeObserver']) {
      if (extras[key] !== undefined) sandbox[key] = extras[key]
    }
  }
  vm.createContext(sandbox)
  vm.runInContext(CLIENT_SRC, sandbox, { filename: 'client.js' })
  assert.ok(captured && typeof captured.factory === 'function', 'ModuleLoader.load 应被调用')
  const kit = createRuntime()
  const plugin = captured.factory((id) => {
    if (id === 'react') return kit.React
    throw new Error('未知模块 ' + id)
  })
  // 挂载插件并捕获槽位注册
  const registrations = {}
  const fakeCtx = {
    effect(fn) { fn() },
    slots: {
      inject(name, factory) { return factory() },
      register(meta, comp) {
        // 同一槽位可以注册多个组件（例如 conversation.input.dock 同时有进度条和目标条）：
        // 按槽位名取第一个注册（向后兼容既有测试），同时按「槽位名:id」保留每个注册。
        if (!registrations[meta.name]) registrations[meta.name] = { meta, comp }
        registrations[meta.name + ':' + meta.id] = { meta, comp }
        return () => {}
      }
    }
  }
  plugin.apply(fakeCtx)
  return { plugin, registrations, intervals, kit, createdStyles, doc, docListeners, fireDoc }
}

/** 假的会话实况接口：GET /live?sessionId= 返回 { ok, sessionId, title, live }（只有本插件自己的数据，没有 task 浮层）。 */
function makeServer(opts = {}) {
  const state = {
    title: opts.title || '',
    live: opts.live || null,
    calls: []
  }
  // 便捷写法：{ tasks: [task] } → 取该任务自带的 live 实况与标题作为服务端实况（不再有任何任务浮层）。
  if (Array.isArray(opts.tasks) && opts.tasks.length) {
    const t = opts.tasks[0]
    state.live = t.live || null
    if (!state.title) state.title = t.title || ''
  }
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    state.calls.push({ url, method })
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: 'sid', title: state.title, live: state.live }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false, message: 'not found' }) })
  }
  return { state, fetchImpl }
}

test('点击会话后进度条只凭本插件 /live 的真实会话实况渲染（无任务浮层、不访问其他插件）', async () => {
  const server = makeServer({
    title: '自动导入的任务',
    live: { state: 'ended', stateLabel: '本轮已结束', percent: 42, todoDone: 1, todoTotal: 2, turnNo: 1 }
  })
  const { registrations, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  assert.ok(dock && typeof dock.comp === 'function', '应注册 conversation.input.dock 进度条')
  assert.equal(dock.meta.inject('sid-abc').sessionId, 'sid-abc')

  const rt = mount(kit, dock.comp, { sessionId: 'sid-abc' })
  await flush()
  try {
    const liveCalls = server.state.calls.filter((c) => c.url.includes('/plugins/dsh-session-progress/live'))
    assert.equal(liveCalls.length, 1, '挂载后应立即请求一次 /live')
    assert.match(liveCalls[0].url, /sessionId=sid-abc/)
    assert.ok(rt.tree, '有真实会话实况就应渲染进度条')
    assert.match(String(rt.tree.props.className), /\bpd-dock\b/)
    assert.equal(rt.tree.props['data-session'], 'sid-abc')
    assert.equal(rt.tree.props['data-task'], undefined, '不再有任何任务浮层字段')
    const txt = textOf(rt.tree)
    assert.match(txt, /自动导入的任务/)
    assert.doesNotMatch(txt, /实况进展/, '顶栏不再放恒定不变的「实况进展」来源徽标')
    assert.doesNotMatch(txt, /交付闸门/)
    const bar = find(rt.tree, (n) => n.props && n.props.role === 'progressbar')
    assert.ok(bar, '应有 progressbar')
    assert.equal(bar.props['aria-label'], '会话进度')
    assert.equal(bar.props['aria-valuenow'], 42)
    const fill = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-fill')
    assert.equal(fill.props.style.width, '42%')
    assert.ok(server.state.calls.every((c) => c.url.includes('/plugins/dsh-session-progress/')), '只访问本插件自己的接口')
    assert.equal(server.state.calls.filter((c) => c.url.includes('/load') || c.url.includes('handoff')).length, 0, '不调用任何其他插件的路由')
  } finally {
    rt.unmount()
  }
})

test('只要会话有真实活动就显示进度条，不需要任何任务浮层；实时更新与空会话隐藏都在本插件内完成', async () => {
  const server = makeServer({
    title: '只聊天没交付',
    live: { state: 'running', stateLabel: '进行中', percent: 33, phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, todoDone: 1, todoTotal: 3 }
  })
  const { registrations, intervals, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-live' })
  await flush()
  try {
    assert.ok(rt.tree, '只凭会话实况就渲染进度条，不要求任何外部任务')
    assert.equal(rt.tree.props['data-task'], undefined)
    const txt = textOf(rt.tree)
    assert.match(txt, /只聊天没交付/)
    assert.doesNotMatch(txt, /实况进展/)
    assert.match(txt, /待办 1\/3 · 编码实现中 · 第 2 轮/)
    let bar = find(rt.tree, (n) => n.props && n.props.role === 'progressbar')
    assert.equal(bar.props['aria-valuenow'], 33)
    // 会话空闲下来（实况变成 empty）后进度条隐藏；再次开始活动又出现
    server.state.live = { state: 'empty', stateLabel: '暂无活动', percent: 0, turnNo: 0 }
    for (const t of intervals.filter((x) => !x.cleared)) t.fn()
    await flush()
    assert.equal(rt.tree, null, '实况为空时隐藏进度条，不占输入框上方位置')
    server.state.live = { state: 'running', stateLabel: '进行中', percent: 55, turnNo: 3 }
    for (const t of intervals.filter((x) => !x.cleared)) t.fn()
    await flush()
    assert.ok(rt.tree, '会话再次活动后进度条重新出现')
    bar = find(rt.tree, (n) => n.props && n.props.role === 'progressbar')
    assert.equal(bar.props['aria-valuenow'], 55)
  } finally {
    rt.unmount()
  }
})

test('同一会话两个挂载点各自轮询 /live，卸载后清理定时器', async () => {
  const server = makeServer({ title: '轮询任务', live: { state: 'running', stateLabel: '进行中', percent: 20, turnNo: 1 } })
  const { registrations, intervals, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const a = mount(kit, dock.comp, { sessionId: 'sid-abc' })
  const b = mount(kit, dock.comp, { sessionId: 'sid-abc' })
  await flush()
  try {
    assert.ok(a.tree && b.tree, '两个挂载点都应显示进度条')
    const liveCount = () => server.state.calls.filter((c) => c.url.includes('/plugins/dsh-session-progress/live')).length
    assert.equal(liveCount(), 2, '两个挂载点各请求一次')
    const active = intervals.filter((t) => !t.cleared)
    assert.ok(active.length >= 2, '应有每 2 秒轮询')
    for (const t of active) t.fn()
    await flush()
    assert.ok(liveCount() >= 4, '轮询应刷新 /live')
  } finally {
    a.unmount()
    b.unmount()
  }
  const leftovers = intervals.filter((t) => !t.cleared)
  assert.equal(leftovers.length, 0, '卸载后应清理轮询定时器')
})

test('运行中的会话显示实况百分比、待办与阶段', async () => {
  const task = {
    id: 'PD-09', title: '实况任务', status: 'active', stage: 'CLARIFY', progress: 5,
    source: { kind: 'session', sessionId: 'sid-live' },
    live: { state: 'running', stateLabel: '进行中', percent: 50, todoDone: 1, todoTotal: 2, phaseLabel: '执行测试', turnNo: 2 }
  }
  const server = makeServer({ tasks: [task] })
  const { registrations, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-live' })
  await flush()
  try {
    const bar = find(rt.tree, (n) => n.props && n.props.role === 'progressbar')
    assert.equal(bar.props['aria-valuenow'], 50, '用实况百分比')
    const txt = textOf(rt.tree)
    assert.doesNotMatch(txt, /实况进展/)
    assert.match(txt, /进行中/)
    assert.match(txt, /待办 1\/2 · 执行测试 · 第 2 轮/)
    assert.match(rt.tree.props.className, /is-running/)
  } finally {
    rt.unmount()
  }
})

/** 服务端/本地口径的 HH:mm。 */
function hhmm(ms) {
  const d = new Date(ms)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

test('进度条显示预计完成时刻、已用时长，并按任务计划节点绘制进展线（每个节点带时间）', async () => {
  const now = Date.now()
  const iso = (ms) => new Date(ms).toISOString()
  const task = {
    id: 'PD-10', title: '带预计的任务', status: 'active', stage: 'CLARIFY', progress: 5,
    source: { kind: 'session', sessionId: 'sid-eta' },
    live: {
      state: 'running', stateLabel: '进行中', percent: 63, todoDone: 2, todoTotal: 4, todoNow: '补边界测试',
      phase: 'testing', phaseLabel: '测试验证中', turnNo: 3, auto: true,
      etaText: '预计还需约 4 分钟', etaMs: 240000, etaBasis: 'plan', etaBasisLabel: '按任务计划节点顺序与典型单项用时 3 分 30 秒 推算每一步结束时间（完成后自动校准）',
      etaAt: iso(now + 240000), etaOverdue: false,
      turnElapsedText: '6 分 40 秒', turnElapsedMs: 400000,
      line: {
        kind: 'plan', kindLabel: '按任务计划', note: '', precision: 'typical', etaMs: 240000, etaAt: iso(now + 240000),
        completedCount: 2, totalCount: 4,
        nodes: [
          { key: 'todo-1', label: '理解需求', title: '理解需求', state: 'done', finishedAt: iso(now - 60000), etaAt: null },
          { key: 'todo-2', label: '写实现', title: '写实现', state: 'done', finishedAt: iso(now - 10000), etaAt: null },
          { key: 'todo-3', label: '补边界测试', title: '补边界测试', state: 'current', etaAt: iso(now + 240000) },
          { key: 'todo-4', label: '提交代码', title: '提交代码', state: 'pending', etaAt: iso(now + 480000) }
        ]
      }
    }
  }
  const server = makeServer({ tasks: [task] })
  const { registrations, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-eta' })
  await flush()
  try {
    const txt = textOf(rt.tree)
    assert.match(txt, new RegExp('预计 ' + hhmm(now + 240000) + ' 完成'), '运行中显示整轮预计完成时刻')
    assert.match(txt, /正在做：补边界测试 · 已用 6 分 40 秒/, '显示正在做的方面与本轮已用时长')
    const eta = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-eta')
    assert.equal(eta.props['data-eta-clock'], hhmm(now + 240000))
    assert.match(eta.props.title, /预计还需约 4 分钟/)
    assert.match(eta.props.title, /按任务计划节点顺序与典型单项用时/)
    const stages = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-stages')
    assert.equal(stages.props.role, 'list')
    assert.equal(stages.props['aria-label'], '任务进展线')
    assert.equal(stages.props['data-line-kind'], 'plan')
    assert.equal(stages.props.title, '按任务计划')
    const chips = Array.from(stages.props.children)
    assert.deepEqual(chips.map((c) => c.props.className), [
      'pd-dock-stage is-done', 'pd-dock-stage is-done', 'pd-dock-stage is-current', 'pd-dock-stage is-pending'
    ])
    assert.equal(chips[2].props['aria-current'], 'step')
    // 已完成节点显示实际完成时刻，未完成节点显示预计完成时刻
    assert.match(chips[0].props.title, new RegExp('完成 ' + hhmm(now - 60000)))
    assert.match(chips[2].props.title, new RegExp('预计 ' + hhmm(now + 240000)))
    assert.match(txt, new RegExp('✓理解需求完成 ' + hhmm(now - 60000) + '✓写实现完成 ' + hhmm(now - 10000) + '3补边界测试预计 ' + hhmm(now + 240000) + '4提交代码预计 ' + hhmm(now + 480000)))
    const spans = []
    const walk = (n) => {
      if (!n || typeof n !== 'object') return
      if (n.props && n.props.className === 'pd-dock-stage-time') spans.push(n)
      const ch = n.props && n.props.children
      if (Array.isArray(ch)) ch.forEach(walk)
      else if (ch && typeof ch === 'object') walk(ch)
    }
    walk(stages)
    assert.equal(spans.length, 4, '四个计划节点都带时间注记')
    assert.equal(spans[1].props.children, '完成 ' + hhmm(now - 10000))
    assert.equal(spans[2].props.children, '预计 ' + hhmm(now + 240000))
  } finally {
    rt.unmount()
  }
})

test('本轮结束后只显示本轮实际用时，不再估预计时间；无待办无计划的旧快照按无计划任务进展线展示', async () => {
  const task = {
    id: 'PD-11', title: '已结束的任务', status: 'active', stage: 'CLARIFY', progress: 5,
    source: { kind: 'session', sessionId: 'sid-ended' },
    live: {
      state: 'ended', stateLabel: '本轮结束', percent: 100, phase: 'delivering', phaseLabel: '已交付', turnNo: 4,
      etaText: '预计还需约 2 分钟', etaMs: 120000, turnElapsedText: '12 分 30 秒', turnElapsedMs: 750000
    }
  }
  const server = makeServer({ tasks: [task] })
  const { registrations, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-ended' })
  await flush()
  try {
    const txt = textOf(rt.tree)
    assert.match(txt, /本轮用时 12 分 30 秒/)
    assert.doesNotMatch(txt, /预计还需/, '已结束的轮次不显示 ETA')
    assert.doesNotMatch(txt, /已用/, '已结束的轮次不再显示「已用」')
    assert.doesNotMatch(txt, /预计 \d\d:\d\d/)
    const eta = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-eta')
    assert.equal(eta.props.title, undefined, '非运行态不挂推算依据')
    // 没有待办也没有计划（无计划任务）且本轮已结束 → 两点线都已完成，不套用工程阶段
    const stages = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-stages')
    assert.equal(stages.props['data-line-kind'], 'adhoc')
    assert.deepEqual(Array.from(stages.props.children).map((c) => c.props.className), [
      'pd-dock-stage is-done', 'pd-dock-stage is-done'
    ])
    assert.match(txt, /✓开始处理✓完成回复/)
  } finally {
    rt.unmount()
  }
})

test('旧版服务端未带 line/etaText 时：有 todo 按待办生成计划线并兜底估算时间；无 todo 走无计划任务两点线', async () => {
  // 情形一：本轮有 todo 列表且完成一半，已用 1 分钟 → ETA 约 1 分钟，依据 todo；进展线来自待办
  const todoTask = {
    id: 'PD-12', title: '兜底估算（待办）', status: 'active', stage: 'CLARIFY', progress: 5,
    source: { kind: 'session', sessionId: 'sid-fb-todo' },
    live: {
      state: 'running', stateLabel: '进行中', percent: 50, phase: 'testing', phaseLabel: '测试验证中', turnNo: 2, auto: true,
      todoDone: 1, todoTotal: 2, todoNow: '补边界测试', progressBasis: 'todo',
      todos: [
        { content: '写实现', status: 'completed' },
        { content: '补边界测试', status: 'in_progress' }
      ],
      turnStartedAt: new Date(Date.now() - 60000).toISOString()
    }
  }
  const server = makeServer({ tasks: [todoTask] })
  const { registrations, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-fb-todo' })
  await flush()
  try {
    const txt = textOf(rt.tree)
    assert.match(txt, /预计还需约 1 分钟/, '缺 etaText 时前端按待办比例兜底估算 ETA')
    assert.match(txt, /正在做：补边界测试 · 已用 1 分/, '缺 turnElapsedText 时按 turnStartedAt 兜底算已用时长')
    const eta = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-eta')
    assert.equal(eta.props.title, '按本轮待办完成度推算')
    const stages = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-stages')
    assert.equal(stages.props['data-line-kind'], 'plan')
    assert.equal(stages.props['aria-label'], '任务进展线')
    const chips = Array.from(stages.props.children)
    assert.deepEqual(chips.map((c) => c.props.className), ['pd-dock-stage is-done', 'pd-dock-stage is-current'])
    assert.equal(chips[1].props['aria-current'], 'step')
    assert.match(txt, /✓写实现2补边界测试/)
    assert.doesNotMatch(txt, /预计 \d\d:\d\d/, '旧快照没有节点时间，不编造具体时刻')
  } finally {
    rt.unmount()
  }

  // 情形二：没有 todo，阶段为「编码实现」已用 1 分钟 → 按阶段经验值 15 分钟粗估，ETA 约 14 分钟；
  // 没有待办/计划 → 进展线是无计划任务两点线，不套用工程阶段
  const stageTask = {
    id: 'PD-13', title: '兜底估算（阶段）', status: 'active', stage: 'CLARIFY', progress: 5,
    source: { kind: 'session', sessionId: 'sid-fb-stage' },
    live: {
      state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1, auto: true,
      progressBasis: 'stage', turnStartedAt: new Date(Date.now() - 60000).toISOString()
    }
  }
  const server2 = makeServer({ tasks: [stageTask] })
  const second = loadPlugin(server2.fetchImpl)
  const dock2 = second.registrations['conversation.input.dock']
  const rt2 = mount(second.kit, dock2.comp, { sessionId: 'sid-fb-stage' })
  await flush()
  try {
    const txt = textOf(rt2.tree)
    assert.match(txt, /预计还需约 14 分钟/, '缺 etaText 且无 todo 时按阶段经验值兜底')
    const eta = find(rt2.tree, (n) => n.props && n.props.className === 'pd-dock-eta')
    assert.match(eta.props.title, /按阶段经验值粗估/)
    // 服务端明确给了 etaText 时必须优先用服务端结果，而不是本地粗估
    assert.equal(eta.props.title.includes('历史'), true)
    const stages = find(rt2.tree, (n) => n.props && n.props.className === 'pd-dock-stages')
    assert.equal(stages.props['data-line-kind'], 'adhoc')
    assert.equal(stages.props.title, '无计划任务')
    assert.deepEqual(Array.from(stages.props.children).map((c) => c.props.className), [
      'pd-dock-stage is-current', 'pd-dock-stage is-pending'
    ])
    assert.match(txt, /1开始处理2完成回复已用 1 分/)
    assert.doesNotMatch(txt, /正在做/, '无计划任务没有计划节点，不显示「正在做」')
  } finally {
    rt2.unmount()
  }
})

test('继续之后旧提示条即时退场：在轮末提示条点「重试并继续」成功，该轮提示条立刻隐藏，不等下次刷新', async () => {
  const failed = {
    state: 'failed', stateLabel: '本轮失败', turnNo: 7, endKind: 'error', endError: '429 Too Many Requests',
    diagnosis: { kind: 'error', code: 'RATE_LIMIT', title: '模型服务限流', cause: '模型服务返回限流', conclusion: '稍等后点重试', verdict: '可重试', retryable: true, actions: ['retry'] }
  }
  const calls = []
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    calls.push({ url, method })
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/turn')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, found: true, summary: failed, control: { available: true, canControl: true, canPause: false, canTerminate: false, canContinue: true, pendingHuman: 0 } }) })
    }
    if (method === 'POST' && url.includes('/plugins/dsh-session-progress/control')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'continue', state: 'running', via: 'native-retry', report: {} }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, kit } = loadPlugin(fetchImpl)
  const rt = mount(kit, registrations['conversation.chat.turnTail'].comp, { sessionId: 'sid-sync', turn: { turn: 7 } })
  await flush()
  try {
    assert.ok(rt.tree, '继续前：失败轮提示条应显示')
    assert.equal(rt.tree.props['data-state'], 'failed')
    const btn = find(rt.tree, (n) => n.props && n.props['data-control'] === 'continue')
    assert.ok(btn, '失败轮应显示重试并继续按钮')
    btn.props.onClick()
    await flush(10)
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1)
    assert.equal(rt.tree, null, '继续成功后旧失败提示条必须立即消失，不能滞留成过期状态')
    assert.ok(calls.filter((c) => c.method === 'GET' && c.url.includes('/turn')).length >= 2, '仍会重新拉取一次该轮小结')
  } finally {
    rt.unmount()
  }
})

test('轮末提示条跟随会话实况：外部继续 / 新一轮开始后旧轮错误提示条自动隐藏，进度条与提示条状态不再打架', async () => {
  let live = {
    state: 'failed', stateLabel: '本轮失败', percent: 60, turnNo: 9, endKind: 'error', endError: '429 Too Many Requests',
    diagnosis: { kind: 'error', code: 'RATE_LIMIT', title: '模型服务限流', cause: '模型服务返回限流', conclusion: '稍等后点重试', verdict: '可重试', retryable: true, actions: ['retry'] }
  }
  const summary9 = {
    state: 'failed', stateLabel: '本轮失败', turnNo: 9, endKind: 'error', endError: '429 Too Many Requests',
    diagnosis: { kind: 'error', code: 'RATE_LIMIT', title: '模型服务限流', cause: '模型服务返回限流', conclusion: '稍等后点重试', verdict: '可重试', retryable: true, actions: ['retry'] }
  }
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: 'sid-bus', title: '联动会话', live: JSON.parse(JSON.stringify(live)), control: { available: true, canControl: true, canPause: live.state === 'running', canTerminate: live.state === 'running', canContinue: live.state !== 'running', pendingHuman: 0 } }) })
    }
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/turn')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, found: true, summary: summary9, control: { available: true, canControl: true, canPause: false, canTerminate: false, canContinue: false, pendingHuman: 0 } }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, intervals, kit } = loadPlugin(fetchImpl)
  const dockRt = mount(kit, registrations['conversation.input.dock'].comp, { sessionId: 'sid-bus' })
  const tailRt = mount(kit, registrations['conversation.chat.turnTail'].comp, { sessionId: 'sid-bus', turn: { turn: 9 } })
  await flush()
  try {
    assert.equal(dockRt.tree.props['data-state'], 'failed')
    assert.ok(tailRt.tree, '实况停在第 9 轮失败时，提示条应显示')
    assert.ok(find(tailRt.tree, (n) => n.props && n.props['data-control'] === 'continue'), '即使 /turn 返回的 control.canContinue 是旧值 false，只要实时快照停在第 9 轮失败，仍应显示继续按钮')
    // 模拟「在别处点继续 / 原生控件继续」：会话实况推进到第 10 轮运行中；dock 下一次轮询拿到新快照后广播。
    live = {
      state: 'running', stateLabel: '进行中', percent: 8, turnNo: 10, phaseLabel: '需求分析中',
      control: { available: true, canControl: true, canPause: true, canTerminate: true, canContinue: false, pendingHuman: 0 }
    }
    const poll = intervals.find((t) => !t.cleared && t.ms === 2000)
    assert.ok(poll, '进度条应有 /live 轮询定时器')
    poll.fn()
    await flush(30)
    assert.equal(dockRt.tree.props['data-state'], 'running', '进度条已切到第 10 轮运行中')
    assert.equal(tailRt.tree, null, '旧的第 9 轮失败提示条应随会话推进自动退场，不能还停在上面的旧状态')
  } finally {
    dockRt.unmount()
    tailRt.unmount()
  }
})

test('空白会话（实况 empty）自动隐藏进度条、不占位；会话真正开始活动后才渲染', async () => {
  const emptyLive = {
    state: 'empty', stateLabel: '暂无活动', percent: 0, turnNo: 0, userMessages: 0, assistantMessages: 0,
    toolCalls: 0, line: { kind: 'adhoc', nodes: [] }, lineKind: 'adhoc'
  }
  const server = makeServer({ title: '', live: emptyLive })
  const { registrations, intervals, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid' })
  await flush()
  try {
    assert.equal(rt.tree, null, '空白新会话（实况 empty）→ 不渲染进度条')
    const active = intervals.filter((t) => !t.cleared)
    assert.ok(active.length >= 1, '应有轮询定时器')
    assert.equal(server.state.calls.some((c) => !c.url.includes('/plugins/dsh-session-progress/')), false, '只访问本插件自己的接口')
    // 用户真正开始对话后，本轮实况变为 running，进度条出现，标题取自本插件 /live 返回的会话标题
    server.state.title = '新开始的会话'
    server.state.live = Object.assign({}, emptyLive, { state: 'running', stateLabel: '进行中', percent: 10, turnNo: 1, userMessages: 1, steps: 1 })
    for (const t of active) t.fn()
    await flush()
    assert.ok(rt.tree, '会话开始活动后进度条出现')
    const text = textOf(rt.tree)
    assert.match(text, /新开始的会话/)
    assert.doesNotMatch(text, /实况进展/)
  } finally {
    rt.unmount()
  }
  const leftovers = intervals.filter((t) => !t.cleared)
  assert.equal(leftovers.length, 0, '卸载后应清理轮询定时器')
})

test('/live 失败或没有实况时，不渲染假进度；轮询继续读取但不抛错', async () => {
  const server = makeServer({ live: null })
  const { registrations, intervals, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-empty' })
  await flush()
  try {
    assert.equal(rt.tree, null, '没有任何可追踪活动时不应显示进度条')
    const active = intervals.filter((t) => !t.cleared)
    for (const t of active) t.fn()
    await flush()
    const liveCalls = server.state.calls.filter((c) => c.url.includes('/plugins/dsh-session-progress/live'))
    assert.ok(liveCalls.length >= 2, '轮询应继续读取 /live')
    assert.equal(rt.tree, null)
  } finally {
    rt.unmount()
  }

  // 网络直接失败：保留空画面，不渲染假进度也不抛错
  const failing = loadPlugin(() => Promise.reject(new Error('network down')))
  const dock2 = failing.registrations['conversation.input.dock']
  const rt2 = mount(failing.kit, dock2.comp, { sessionId: 'sid-down' })
  await flush()
  try {
    assert.equal(rt2.tree, null)
  } finally {
    rt2.unmount()
  }
})

test('进度条左上角徽标渲染编程代码图形（</> 内联 SVG），不再显示旧的旋转箭头字符，状态色随实况变化', async () => {
  const server = makeServer({
    title: '图标测试',
    live: { state: 'running', stateLabel: '进行中', percent: 64, turnNo: 2 }
  })
  const { registrations, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-icon' })
  await flush()
  try {
    assert.ok(rt.tree, '有实况时应渲染进度条')
    const badge = find(rt.tree, (n) => n.props && /pd-dock-glyph/.test(String(n.props.className || '')))
    assert.ok(badge, '应有左上角徽标')
    assert.match(String(badge.props.className), /is-accent/, '运行中仍用强调色')
    const svg = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-code-svg')
    assert.ok(svg, '徽标内应渲染代码图形 SVG')
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.viewBox, '0 0 24 24')
    assert.equal(svg.props.stroke, 'currentColor')
    assert.ok(find(svg, (n) => n.type === 'path'), '代码图形由路径构成')
    assert.ok(find(svg, (n) => n.props && n.props.d === 'M13.5 5.5l-3 13'), '包含代码斜杠')
    assert.doesNotMatch(textOf(badge), /↻/, '不再显示旧的旋转箭头字符')
  } finally {
    rt.unmount()
  }
})

function memoryStorage() {
  const data = {}
  return {
    data,
    getItem(k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null },
    setItem(k, v) { data[k] = String(v) },
    removeItem(k) { delete data[k] }
  }
}

test('任务复杂度与子智能体：按服务端 live.complexity / live.agents 渲染芯片，并说明判断依据', async () => {
  const server = makeServer({
    live: {
      state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, auto: true,
      progressBasis: 'todo', todoDone: 1, todoTotal: 3, todoNow: '重构登录模块',
      complexity: { key: 'complex', label: '复杂', multiplier: 1.35, score: 4, factors: ['计划 5 步 · 工作量 5.4 单位', '需求关键词：重构、迁移'] },
      agents: [
        { id: 'a', label: 'AI 工程师', state: 'running', stateLabel: '进行中', phaseLabel: '编码实现中', percent: 40, etaMs: 120000, etaText: '预计还需约 2 分钟', active: true },
        { id: 'b', label: '测试官', state: 'ended', stateLabel: '已结束', percent: 100, active: false }
      ],
      agentTotal: 2, agentActive: 1,
      turnStartedAt: new Date(Date.now() - 60000).toISOString()
    }
  })
  const { registrations, kit } = loadPlugin(server.fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-cx' })
  await flush()
  try {
    const chip = find(rt.tree, (n) => n.props && n.props['data-complexity'])
    assert.ok(chip, '应显示任务复杂度芯片')
    assert.equal(chip.props['data-complexity'], 'complex')
    assert.equal(chip.props.className, 'pd-dock-complexity is-complex')
    assert.equal(textOf(chip), '复杂度 · 复杂')
    assert.match(chip.props.title, /任务复杂度：复杂/)
    assert.match(chip.props.title, /工作量 5\.4 单位/)
    // 子智能体只在正文逐卡呈现，顶栏不再重复一枚汇总芯片
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-agents']), null, '顶栏不显示子智能体汇总芯片')
    const row = find(rt.tree, (n) => n.props && String(n.props.className || '').includes('pd-dock-agents-row'))
    assert.ok(row, '正文应渲染子智能体进度区')
    assert.equal(row.props['aria-label'], '子智能体进展')
    const agentA = find(rt.tree, (n) => n.props && n.props['data-agent'] === 'a')
    const agentB = find(rt.tree, (n) => n.props && n.props['data-agent'] === 'b')
    assert.ok(agentA && agentB, '正文应逐个渲染子智能体卡片')
    assert.match(String(agentA.props.className), /is-active/)
    assert.match(textOf(agentA), /AI 工程师/)
    assert.match(textOf(agentA), /编码实现中 · 40%/)
    assert.match(String(agentB.props.className), /is-idle/)
    assert.match(textOf(agentB), /测试官/)
    // 旧版服务端没有 complexity / agents 字段时不编造芯片与卡片
    const old = makeServer({ live: { state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1, auto: true, turnStartedAt: new Date().toISOString() } })
    const second = loadPlugin(old.fetchImpl)
    const rt2 = mount(second.kit, second.registrations['conversation.input.dock'].comp, { sessionId: 'sid-old' })
    await flush()
    try {
      assert.equal(find(rt2.tree, (n) => n.props && n.props['data-complexity']), null)
      assert.equal(find(rt2.tree, (n) => n.props && n.props['data-agents']), null)
      assert.equal(find(rt2.tree, (n) => n.props && n.props['data-agent']), null, '旧版服务端不编造子智能体卡片')
    } finally { rt2.unmount() }
  } finally {
    rt.unmount()
  }
})

test('缺 etaText 时前端按阶段粗估也会乘以任务复杂度；复杂任务估得比中等更久', async () => {
  const make = (key, label, multiplier) => makeServer({
    live: {
      state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1, auto: true,
      progressBasis: 'stage', complexity: { key, label, multiplier, score: 0, factors: [] },
      turnStartedAt: new Date(Date.now() - 60000).toISOString()
    }
  })
  const plain = loadPlugin(make('moderate', '中等', 1).fetchImpl)
  const rtPlain = mount(plain.kit, plain.registrations['conversation.input.dock'].comp, { sessionId: 'sid-m' })
  const complex = loadPlugin(make('complex', '复杂', 1.35).fetchImpl)
  const rtComplex = mount(complex.kit, complex.registrations['conversation.input.dock'].comp, { sessionId: 'sid-c' })
  await flush()
  try {
    const etaPlain = find(rtPlain.tree, (n) => n.props && n.props.className === 'pd-dock-eta')
    const etaComplex = find(rtComplex.tree, (n) => n.props && n.props.className === 'pd-dock-eta')
    assert.match(textOf(etaPlain), /预计还需约 14 分钟/)
    assert.match(textOf(etaComplex), /预计还需约 19 分钟/)
    assert.match(etaComplex.props.title, /按阶段经验值粗估（任务复杂度：复杂）/)
    assert.doesNotMatch(etaPlain.props.title, /任务复杂度/)
  } finally {
    rtPlain.unmount()
    rtComplex.unmount()
  }
})

test('设置面板：齿轮打开面板，切换主题写到 data-pd-theme，开关可隐藏 ETA；偏好写入 localStorage 并在重新加载后保留', async () => {
  const storage = memoryStorage()
  const server = makeServer({
    live: {
      state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1, auto: true,
      progressBasis: 'stage', etaText: '预计还需约 14 分钟', etaMs: 840000,
      turnStartedAt: new Date(Date.now() - 60000).toISOString()
    }
  })
  const { registrations, kit } = loadPlugin(server.fetchImpl, undefined, storage)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-set' })
  await flush()
  try {
    assert.equal(rt.tree.props['data-pd-theme'], 'auto', '默认跟随 DSH')
    assert.equal(rt.tree.props['data-pd-font-size'], 'md', '插件字体默认标准字号')
    assert.equal(rt.tree.props['data-pd-font-weight'], 'auto', '插件字体默认跟随主题字重层级')
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-settings'), null, '默认收起设置面板')
    const gear = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear')
    assert.ok(gear, '应有一个很小的设置按钮，不占进度条主体空间')
    assert.equal(gear.props.type, 'button')
    assert.equal(gear.props['aria-expanded'], 'false')
    assert.equal(gear.props['aria-label'], '进度条设置')
    assert.ok(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-eta'), '默认显示 ETA')

    gear.props.onClick({})
    await flush()
    const panel = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-settings')
    assert.ok(panel, '点齿轮后展开设置面板')
    assert.equal(panel.props.id, 'pd-dock-settings')
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear').props['aria-expanded'], 'true')
    const themeButtons = ['auto', 'ink', 'eclipse', 'forest', 'dusk'].map((k) => find(rt.tree, (n) => n.props && n.props['data-theme'] === k))
    assert.ok(themeButtons.every(Boolean), '应保留原有静态主题并提供新的设计主题')
    assert.equal(themeButtons[0].props['aria-checked'], 'true')
    assert.equal(themeButtons[1].props['aria-checked'], 'false')
    for (const key of ['sm', 'md', 'lg']) {
      assert.ok(find(rt.tree, (n) => n.props && n.props['data-font-size'] === key), '应提供插件字号选项 ' + key)
    }
    for (const key of ['auto', 'regular', 'medium', 'bold']) {
      assert.ok(find(rt.tree, (n) => n.props && n.props['data-font-weight'] === key), '应提供插件字重选项 ' + key)
    }
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-font-size'] === 'md').props['aria-checked'], 'true')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-font-weight'] === 'auto').props['aria-checked'], 'true')

    // 切到墨蓝主题
    themeButtons[1].props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-pd-theme'], 'ink')
    assert.match(rt.tree.props.className, /\bpd-dock\b/, '主题通过根节点 data-pd-theme 生效，样式只作用于进度条')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-theme'] === 'ink').props['aria-checked'], 'true')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-theme'] === 'auto').props['aria-checked'], 'false')

    // 调整全插件字号与字重：根节点偏好属性驱动所有插件字体，不再只作用于百分比
    find(rt.tree, (n) => n.props && n.props['data-font-size'] === 'lg').props.onClick({})
    await flush()
    find(rt.tree, (n) => n.props && n.props['data-font-weight'] === 'bold').props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-pd-font-size'], 'lg')
    assert.equal(rt.tree.props['data-pd-font-weight'], 'bold')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-font-size'] === 'lg').props['aria-checked'], 'true')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-font-weight'] === 'auto').props['aria-checked'], 'false')
    assert.deepEqual(JSON.parse(storage.data['dsh-session-progress:prefs:v1']), { theme: 'ink', fontSize: 'lg', fontWeight: 'bold', showEta: true, showComplexity: true, showNodeTimes: true, showAgents: true, showTelemetry: true, showHealth: true, takeover: true, takeoverGoal: true, collapsed: false })

    // 关掉「预计完成时刻」：ETA 药丸消失、开关 aria-pressed=false
    const etaToggle = find(rt.tree, (n) => n.props && n.props['data-pref'] === 'showEta')
    assert.equal(etaToggle.props['aria-pressed'], 'true')
    etaToggle.props.onClick({})
    await flush()
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-eta'), null, '关闭后不渲染 ETA 药丸')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-pref'] === 'showEta').props['aria-pressed'], 'false')
    assert.equal(JSON.parse(storage.data['dsh-session-progress:prefs:v1']).showEta, false)
    // 再点一次恢复
    find(rt.tree, (n) => n.props && n.props['data-pref'] === 'showEta').props.onClick({})
    await flush()
    assert.ok(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-eta'))
  } finally {
    rt.unmount()
  }

  // 重新加载插件（相当于刷新页面）：偏好从同一个 localStorage 读回
  const second = loadPlugin(server.fetchImpl, undefined, storage)
  const rt2 = mount(second.kit, second.registrations['conversation.input.dock'].comp, { sessionId: 'sid-set' })
  await flush()
  try {
    assert.equal(rt2.tree.props['data-pd-theme'], 'ink', '刷新后主题仍是上次选的墨蓝')
    assert.equal(rt2.tree.props['data-pd-font-size'], 'lg', '刷新后保留插件字号')
    assert.equal(rt2.tree.props['data-pd-font-weight'], 'bold', '刷新后保留插件字重')
    assert.equal(find(rt2.tree, (n) => n.props && n.props.className === 'pd-dock-settings'), null, '刷新后设置面板默认仍收起')
  } finally {
    rt2.unmount()
  }

  // localStorage 不可用（抛错）时回退默认偏好，不影响进度条渲染
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } }
  const third = loadPlugin(server.fetchImpl, undefined, broken)
  const rt3 = mount(third.kit, third.registrations['conversation.input.dock'].comp, { sessionId: 'sid-set' })
  await flush()
  try {
    assert.equal(rt3.tree.props['data-pd-theme'], 'auto')
    assert.ok(find(rt3.tree, (n) => n.props && n.props.className === 'pd-dock-gear'), 'localStorage 不可用时仍能渲染设置按钮')
  } finally {
    rt3.unmount()
  }
})

test('全插件字体样式：所有文字字号随偏好缩放、字重可全局覆盖，旧版进度数字偏好自动迁移，非法值回退默认', async () => {
  const storage = memoryStorage()
  storage.setItem('dsh-session-progress:prefs:v1', JSON.stringify({ fontSize: 'huge', fontWeight: 'black', pctSize: 'lg', pctWeight: 'bold' }))
  const server = makeServer({
    live: { state: 'running', stateLabel: '进行中', percent: 64, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1 }
  })
  const { registrations, kit, createdStyles } = loadPlugin(server.fetchImpl, undefined, storage)
  const rt = mount(kit, registrations['conversation.input.dock'].comp, { sessionId: 'sid-pct-style' })
  await flush()
  try {
    assert.equal(rt.tree.props['data-pd-font-size'], 'md', '新字号字段非法时回退标准，不让旧字段越权')
    assert.equal(rt.tree.props['data-pd-font-weight'], 'auto', '新字重字段非法时回退默认层级')
  } finally {
    rt.unmount()
  }
  const css = createdStyles.map((el) => el.textContent).join('\n')

  // 每一个字号 token 都乘以全插件系数，且缩放发生在宿主字号 clamp 之后，任何层级都不会被上限卡住
  const fontTokens = css.split('\n').map((line) => line.trim()).filter((line) => /^--pd-fs-[a-z0-9-]+:/.test(line))
  assert.ok(fontTokens.length >= 15, '字号层级保持完整的 15+ 个 token')
  assert.ok(fontTokens.every((line) => line.includes('var(--pd-font-scale,1)')), '所有字号 token 必须随全插件字号偏好缩放')
  assert.match(css, /--pd-fs-tiny:calc\(clamp\(8px,calc\(var\(--pd-font-base\) \* \.643\),12px\) \* var\(--pd-font-scale,1\)\)/)
  assert.match(css, /--pd-fs-title:calc\(clamp\(12px,calc\(var\(--pd-font-base\) \* 1\),17px\) \* var\(--pd-font-scale,1\)\)/)
  assert.match(css, /--pd-fs-pct:calc\(clamp\(11px,calc\(var\(--pd-font-base\) \* \.893\),16px\) \* var\(--pd-font-scale,1\)\)/)
  assert.match(css, /--pd-fs-pct-aurora:calc\(clamp\(12px,calc\(var\(--pd-font-base\) \* 1\.107\),20px\) \* var\(--pd-font-scale,1\)\)/)
  assert.match(css, /--pd-fs-pct-matrix:calc\(clamp\(12px,calc\(var\(--pd-font-base\) \* 1\.071\),19px\) \* var\(--pd-font-scale,1\)\)/)
  assert.match(css, /--pd-fs-pct-chrome:calc\(clamp\(13px,calc\(var\(--pd-font-base\) \* 1\.179\),21px\) \* var\(--pd-font-scale,1\)\)/)

  // 进度条和轮末提示条共用同一套全插件大小/字重偏好；目标带并入 .pd-dock 内部，不再有独立的 .pd-goal 作用域
  assert.match(css, /\.pd-dock\[data-pd-font-size="sm"\],\.pd-turn-end\[data-pd-font-size="sm"\]\{--pd-font-scale:\.9\}/)
  assert.match(css, /\.pd-dock\[data-pd-font-size="md"\],\.pd-turn-end\[data-pd-font-size="md"\]\{--pd-font-scale:1\}/)
  assert.match(css, /\.pd-dock\[data-pd-font-size="lg"\],\.pd-turn-end\[data-pd-font-size="lg"\]\{--pd-font-scale:1\.12\}/)
  assert.match(css, /\.pd-dock\[data-pd-font-weight="regular"\],\.pd-turn-end\[data-pd-font-weight="regular"\]\{--pd-font-weight-fixed:400\}/)
  assert.match(css, /\.pd-dock\[data-pd-font-weight="medium"\],\.pd-turn-end\[data-pd-font-weight="medium"\]\{--pd-font-weight-fixed:550\}/)
  assert.match(css, /\.pd-dock\[data-pd-font-weight="bold"\],\.pd-turn-end\[data-pd-font-weight="bold"\]\{--pd-font-weight-fixed:700\}/)
  assert.doesNotMatch(css, /\.pd-goal/, '独立目标条样式应已清理')
  for (const scope of ['.pd-dock', '.pd-turn-end']) {
    for (const key of ['regular', 'medium', 'bold']) {
      assert.ok(css.includes(scope + '[data-pd-font-weight="' + key + '"] *'), '字重覆盖应作用于 ' + scope + ' 的所有文字节点')
    }
  }
  assert.ok(css.includes('font-weight:var(--pd-font-weight-fixed)!important'), '固定字重偏好需要覆盖主题与层级原有字重')
  assert.doesNotMatch(css, /--pd-pct-scale/, '旧的百分比专用缩放变量应清理')

  // 默认状态仍保留主题百分比层级，不破坏原有主题排版
  assert.match(css, /\.pd-dock-pct\{[^}]*font-weight:var\(--pd-pct-weight\);font-size:var\(--pd-fs-pct\)/)
  assert.match(css, /\.pd-dock\[data-pd-theme="matrix"\]\{[\s\S]*?--pd-pct-weight-default:400;/)
  assert.match(css, /\.pd-dock\[data-pd-theme="abyss"\]\{[\s\S]*?--pd-pct-weight-default:300;/)
  for (const key of ['aurora', 'matrix', 'chrome', 'eclipse', 'abyss', 'velvet', 'celadon']) {
    assert.match(css, new RegExp('\\.pd-dock\\[data-pd-theme="' + key + '"\\] \\.pd-dock-pct\\{[\\s\\S]*?font-weight:var\\(--pd-pct-weight\\)'))
  }

  // v0.6.4 存下的 pctSize/pctWeight 继续生效，并在下次保存时写为新字段
  const legacyStorage = memoryStorage()
  legacyStorage.setItem('dsh-session-progress:prefs:v1', JSON.stringify({ pctSize: 'lg', pctWeight: 'bold' }))
  const legacy = loadPlugin(server.fetchImpl, undefined, legacyStorage)
  const legacyRt = mount(legacy.kit, legacy.registrations['conversation.input.dock'].comp, { sessionId: 'sid-pct-style' })
  await flush()
  try {
    assert.equal(legacyRt.tree.props['data-pd-font-size'], 'lg', '旧版大字号迁移为全插件大字号')
    assert.equal(legacyRt.tree.props['data-pd-font-weight'], 'bold', '旧版加粗迁移为全插件加粗')
  } finally {
    legacyRt.unmount()
  }
})

test('全插件字体偏好：设置改变后，已经显示的轮末提示条同步更新字号与字重', async () => {
  const storage = memoryStorage()
  const server = makeServer({
    live: { state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1 }
  })
  const fetchImpl = (url, options) => {
    if (String(url).includes('/plugins/dsh-session-progress/turn')) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          ok: true, found: true,
          summary: { state: 'delivered', stateLabel: '已交付', turnNo: 3, turnDurationMs: 1200 },
          control: { available: true, canPause: false, canTerminate: false, canContinue: false }
        })
      })
    }
    return server.fetchImpl(url, options)
  }
  const { registrations, kit } = loadPlugin(fetchImpl, undefined, storage)
  const dockRt = mount(kit, registrations['conversation.input.dock'].comp, { sessionId: 'sid-font-sync' })
  const tailRt = mount(kit, registrations['conversation.chat.turnTail'].comp, { sessionId: 'sid-font-sync', turn: { turn: 3 } })
  await flush()
  try {
    assert.equal(tailRt.tree.props['data-pd-font-size'], 'md', '轮末提示条默认标准字号')
    assert.equal(tailRt.tree.props['data-pd-font-weight'], 'auto', '轮末提示条默认保留主题字重层级')
    find(dockRt.tree, (n) => n.props && n.props.className === 'pd-dock-gear').props.onClick({})
    await flush()
    find(dockRt.tree, (n) => n.props && n.props['data-font-size'] === 'lg').props.onClick({})
    await flush()
    find(dockRt.tree, (n) => n.props && n.props['data-font-weight'] === 'medium').props.onClick({})
    await flush()
    assert.equal(tailRt.tree.props['data-pd-font-size'], 'lg', '轮末提示条即时跟随全插件字号')
    assert.equal(tailRt.tree.props['data-pd-font-weight'], 'medium', '轮末提示条即时跟随全插件字重')
    assert.equal(dockRt.tree.props['data-pd-font-size'], 'lg')
    assert.equal(dockRt.tree.props['data-pd-font-weight'], 'medium')
  } finally {
    dockRt.unmount()
    tailRt.unmount()
  }
})

test('语境副标签只剩复杂度：走 UI 无衬线标尺，主题不覆盖字体；宽容器顶栏固定单行、只截标题', async () => {
  const storage = memoryStorage()
  const server = makeServer({
    live: {
      state: 'running', stateLabel: '进行中', percent: 58, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1,
      complexity: { key: 'moderate', label: '中等' }
    }
  })
  const { registrations, kit, createdStyles } = loadPlugin(server.fetchImpl, undefined, storage)
  const rt = mount(kit, registrations['conversation.input.dock'].comp, { sessionId: 'sid-label-type' })
  await flush()
  try {
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-basis'), null, '不再渲染「实况进展」来源徽标')
    assert.ok(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-complexity is-moderate'), '复杂度副标签正常渲染')
    assert.doesNotMatch(textOf(rt.tree), /实况进展/, '顶栏文案里不再有「实况进展」')
  } finally {
    rt.unmount()
  }
  const css = createdStyles.map((el) => el.textContent).join('\n')

  assert.match(css, /--pd-font-base-host:clamp\(12px,var\(--dsh-content-font-size,14px\),18px\)/, '提供不跟随主题局部微调的宿主基准')
  assert.equal((css.match(/--pd-font-base-host:/g) || []).length, 1, '主题不得覆盖宿主基准')
  assert.match(css, /--pd-fs-label:calc\(clamp\(9\.6px,calc\(var\(--pd-font-base-host\) \* \.8\),14px\) \* var\(--pd-font-scale,1\)\)/, '语境副标签字号 token 使用宿主基准，默认 14px → 11.2px 并随全局字号缩放')

  const baseComplexity = css.match(/^\.pd-dock-complexity\{([^}]*)\}/m)?.[1] || ''
  for (const declaration of ['font-family:var(--pd-font-sans)', 'font-style:normal', 'font-size:var(--pd-fs-label)', 'font-weight:500', 'line-height:1.5', 'letter-spacing:.04em']) {
    assert.ok(baseComplexity.includes(declaration), '复杂度标尺应包含 ' + declaration)
  }

  assert.doesNotMatch(css, /pd-dock-basis/, '「实况进展」的基础样式与 7 套主题装饰规则随标签一并移除')
  const themeLabelRules = css.match(/\.pd-dock\[data-pd-theme="[a-z]+"\] \.pd-dock-complexity(?:::before)?\{[^}]*\}/g) || []
  assert.equal(themeLabelRules.length, 0, '主题不再覆写复杂度副标签的字体、字号或装饰')

  // 宽容器（≥821px）顶栏固定单行：状态区不换行、不收缩，空间不足只由可省略的标题吸收；窄容器才允许换行
  assert.match(css, /@container \(min-width: 821px\)\{\s*\.pd-dock-top\{flex-wrap:nowrap\}\s*\.pd-dock-meta\{flex:none;flex-wrap:nowrap\}\s*\}/, '宽容器顶栏不换行且状态区不收缩')
  assert.match(css, /@container \(max-width: 820px\)\{\s*\.pd-dock-meta\{margin-left:0;justify-content:flex-start\}\s*\.pd-dock-title\{flex:1 1 12em\}\s*\}/, '窄容器状态区换行并左对齐')
  assert.match(css, /\.pd-dock-summary\{[^}]*min-width:0/, '摘要可收缩')
  assert.match(css, /\.pd-dock-title\{[^}]*overflow:hidden;text-overflow:ellipsis;white-space:nowrap/, '标题可省略')
  assert.doesNotMatch(css, /\.pd-dock-basis|\.pd-dock-agents(?![-\w])/, '旧顶栏的「实况进展」与子智能体汇总芯片样式已清除')
})

test('接管原生任务清单：进度条显示时才在 <html> 上打标记，原生面板由自有样式隐藏；卸载或关掉偏好即恢复', async () => {
  const attrs = {}
  const docEl = {
    setAttribute(k, v) { attrs[k] = v },
    removeAttribute(k) { delete attrs[k] }
  }
  const now = Date.now()
  const iso = (ms) => new Date(ms).toISOString()
  const task = {
    id: 'PD-20', title: '接管原生任务清单', status: 'active', stage: 'CLARIFY', progress: 10,
    live: {
      state: 'running', stateLabel: '进行中', percent: 40, todoDone: 1, todoTotal: 5, todoNow: '写代码',
      phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, auto: true,
      line: {
        kind: 'plan', kindLabel: '按任务清单', note: '', precision: 'typical',
        nodes: [
          { key: 'todo-1', label: '理解需求', title: '理解需求', state: 'done', finishedAt: iso(now - 90000), etaAt: null },
          { key: 'todo-2', label: '写代码', title: '写代码', state: 'current', etaAt: iso(now + 60000) },
          { key: 'todo-3', label: '补测试', title: '补测试', state: 'pending', etaAt: iso(now + 120000) },
          { key: 'todo-4', label: '跑回归', title: '跑回归', state: 'pending', etaAt: iso(now + 180000) },
          { key: 'todo-5', label: '提交代码', title: '提交代码', state: 'pending', etaAt: iso(now + 240000) }
        ]
      }
    }
  }
  const server = makeServer({ tasks: [task] })
  const storage = { data: {}, getItem(k) { return this.data[k] ?? null }, setItem(k, v) { this.data[k] = v } }
  const { registrations, kit, createdStyles } = loadPlugin(server.fetchImpl, undefined, storage, docEl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-takeover' })
  await flush()
  try {
    // 样式里带隐藏原生任务清单的规则，且该规则只挂在 html 的标记属性上，不直接改宿主组件
    const css = createdStyles.map((s) => s.textContent).join('\n')
    assert.match(css, /html\[data-dsh-progress-owns-todos="1"\] \[data-testid="todo-panel"\]\{display:none !important\}/)
    // 进度条可见 → 标记出现
    assert.equal(attrs['data-dsh-progress-owns-todos'], '1')
    // 计划型列表改成纵向任务清单（视觉系统 v2：ledger 列表，不再横行截断芯片，也不是旧卡片网格），标题允许换行
    assert.match(css, /\.pd-dock-stages\[data-line-kind="plan"\]\{[^}]*flex-direction:column/)
    assert.match(css, /\.pd-dock-stages\[data-line-kind="plan"\] \.pd-dock-stage-label\{[^}]*white-space:normal/)
    // 5 项计划：默认折叠成前 3 项，按钮说明还剩几项
    const list1 = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-stages')
    assert.equal(Array.from(list1.props.children).length, 3, '超过 4 项时默认只展示前 3 项')
    const more = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-moretasks')
    assert.equal(more.props.type, 'button')
    assert.equal(more.props['aria-expanded'], 'false')
    assert.match(textOf(more), /展开全部 5 项（还有 2 项）/)
    // 展开 → 全部 5 项；再点收起
    more.props.onClick({})
    await flush()
    const list2 = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-stages')
    assert.equal(Array.from(list2.props.children).length, 5, '展开后展示全部计划节点')
    const less = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-moretasks')
    assert.equal(less.props['aria-expanded'], 'true')
    assert.match(textOf(less), /收起任务清单/)
    less.props.onClick({})
    await flush()
    assert.equal(Array.from(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-stages').props.children).length, 3)
    // 在设置里关掉「接管任务清单」→ 标记立即移除，原生面板回来；再打开 → 恢复
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear').props.onClick({})
    await flush()
    const toggle = find(rt.tree, (n) => n.props && n.props['data-pref'] === 'takeover')
    assert.ok(toggle, '设置面板里应有「接管任务清单」开关')
    assert.equal(toggle.props['aria-pressed'], 'true')
    toggle.props.onClick({})
    await flush()
    assert.equal(attrs['data-dsh-progress-owns-todos'], undefined, '关掉偏好后标记移除，原生任务清单不被隐藏')
    assert.equal(JSON.parse(storage.data['dsh-session-progress:prefs:v1']).takeover, false)
    find(rt.tree, (n) => n.props && n.props['data-pref'] === 'takeover').props.onClick({})
    await flush()
    assert.equal(attrs['data-dsh-progress-owns-todos'], '1', '重新打开后标记回来')
  } finally {
    rt.unmount()
  }
  assert.equal(attrs['data-dsh-progress-owns-todos'], undefined, '进度条卸载后标记必须清理，原生任务清单自动恢复')

  // 进度条不显示（会话空白）时不打标记，原生任务清单保持可见
  const blank = makeServer({})
  const second = loadPlugin(blank.fetchImpl, undefined, undefined, docEl)
  const rt2 = mount(second.kit, second.registrations['conversation.input.dock'].comp, { sessionId: 'sid-blank' })
  await flush()
  try {
    assert.equal(attrs['data-dsh-progress-owns-todos'], undefined, '没有进度条时不应隐藏原生任务清单')
  } finally {
    rt2.unmount()
  }

  // 同一页面挂载了两个可见进度条：卸载其中一个时标记必须保留，最后一个卸载才撤销（引用计数）
  const shared = makeServer({ tasks: [task] })
  const third = loadPlugin(shared.fetchImpl, undefined, undefined, docEl)
  const comp = third.registrations['conversation.input.dock'].comp
  const rtA = mount(third.kit, comp, { sessionId: 'sid-takeover' })
  const rtB = mount(third.kit, comp, { sessionId: 'sid-takeover' })
  await flush()
  assert.equal(attrs['data-dsh-progress-owns-todos'], '1')
  rtA.unmount()
  await flush()
  assert.equal(attrs['data-dsh-progress-owns-todos'], '1', '还有一个可见实例时不能撤销标记')
  rtB.unmount()
  await flush()
  assert.equal(attrs['data-dsh-progress-owns-todos'], undefined, '最后一个实例卸载后才恢复原生任务清单')
})

test('进度条可以像 DSH 原生任务条一样收缩：点标题或箭头收成单行摘要，进度轨与进展线隐藏；偏好持久化，刷新后保持', async () => {
  const now = Date.now()
  const iso = (ms) => new Date(ms).toISOString()
  const task = {
    id: 'PD-21', title: '可收缩的进度条', status: 'active', stage: 'CODING', progress: 40,
    live: {
      state: 'running', stateLabel: '进行中', percent: 40, todoDone: 1, todoTotal: 5, todoNow: '写代码',
      phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, auto: true,
      line: {
        kind: 'plan', kindLabel: '按任务清单', note: '', precision: 'typical',
        nodes: [
          { key: 'todo-1', label: '理解需求', title: '理解需求', state: 'done', finishedAt: iso(now - 90000), etaAt: null },
          { key: 'todo-2', label: '写代码', title: '写代码', state: 'current', etaAt: iso(now + 60000) },
          { key: 'todo-3', label: '补测试', title: '补测试', state: 'pending', etaAt: iso(now + 120000) },
          { key: 'todo-4', label: '跑回归', title: '跑回归', state: 'pending', etaAt: iso(now + 180000) },
          { key: 'todo-5', label: '提交代码', title: '提交代码', state: 'pending', etaAt: iso(now + 240000) }
        ]
      }
    }
  }
  const server = makeServer({ tasks: [task] })
  const storage = { data: {}, getItem(k) { return this.data[k] ?? null }, setItem(k, v) { this.data[k] = v } }
  const { registrations, kit, createdStyles } = loadPlugin(server.fetchImpl, undefined, storage)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-collapse' })
  await flush()
  const byClass = (name) => find(rt.tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf(name) >= 0)
  try {
    // 默认展开：完整进度条在，箭头按钮处于 aria-expanded=true
    assert.equal(rt.tree.props['data-collapsed'], 'false')
    assert.ok(byClass('pd-dock-track'), '展开时渲染进度轨')
    assert.ok(byClass('pd-dock-stages'), '展开时渲染进展线')
    assert.ok(byClass('pd-dock-foot-note'), '展开时渲染脚注')
    const css = createdStyles.map((s) => s.textContent).join('\n')
    assert.match(css, /\.pd-dock\.is-collapsed \.pd-dock-collapse svg\{transform:rotate\(180deg\)\}/)
    assert.match(css, /\.pd-dock\.is-collapsed \.pd-dock-bar\{padding:calc\(var\(--pd-bar-py\) - 3px\) var\(--pd-bar-px\)\}/)
    const t1 = byClass('pd-dock-collapse')
    assert.equal(t1.props.type, 'button')
    assert.equal(t1.props['aria-expanded'], 'true')
    assert.equal(t1.props['aria-controls'], 'pd-dock-body')
    assert.equal(t1.props['aria-label'], '收起进度条')

    // 点箭头收起 → 只剩单行摘要
    t1.props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-collapsed'], 'true')
    assert.match(rt.tree.props.className, /\bis-collapsed\b/)
    assert.equal(byClass('pd-dock-track'), null, '收起后不渲染进度轨')
    assert.equal(byClass('pd-dock-stages'), null, '收起后不渲染进展线')
    assert.equal(byClass('pd-dock-foot-note'), null, '收起后不渲染脚注')
    assert.equal(byClass('pd-dock-complexity'), null, '收起后不渲染复杂度徽标')
    assert.ok(byClass('pd-dock-summary'), '摘要按钮仍在')
    assert.ok(byClass('pd-dock-gear'), '收起后仍能打开设置')
    assert.equal(textOf(byClass('pd-dock-title')), '可收缩的进度条', '摘要仍显示任务标题')
    assert.match(textOf(byClass('pd-dock-state')), /进行中/, '摘要仍显示状态')
    assert.match(textOf(byClass('pd-dock-pct')), /%$/, '摘要仍显示百分比')
    const t2 = byClass('pd-dock-collapse')
    assert.equal(t2.props['aria-expanded'], 'false')
    assert.equal(t2.props['aria-label'], '展开进度详情')
    assert.equal(JSON.parse(storage.data['dsh-session-progress:prefs:v1']).collapsed, true, '收起状态写入偏好')
    // 收起时点齿轮：先展开再打开设置面板
    byClass('pd-dock-gear').props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-collapsed'], 'false', '点齿轮会先展开')
    assert.ok(find(rt.tree, (n) => n.props && n.props.id === 'pd-dock-settings'), '设置面板可见')
    assert.equal(JSON.parse(storage.data['dsh-session-progress:prefs:v1']).collapsed, false)
    // 再收起 → 面板一并收起；点标题摘要 → 展开回来
    byClass('pd-dock-collapse').props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-collapsed'], 'true')
    assert.equal(find(rt.tree, (n) => n.props && n.props.id === 'pd-dock-settings'), null, '收起时设置面板不显示')
    byClass('pd-dock-summary').props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-collapsed'], 'false', '点标题摘要可展开')
    assert.ok(byClass('pd-dock-track'))
    // 最后收起来，卸载后模拟刷新页面重新加载插件
    byClass('pd-dock-collapse').props.onClick({})
    await flush()
  } finally {
    rt.unmount()
  }

  const second = loadPlugin(server.fetchImpl, undefined, storage)
  const rt2 = mount(second.kit, second.registrations['conversation.input.dock'].comp, { sessionId: 'sid-collapse' })
  await flush()
  try {
    assert.equal(rt2.tree.props['data-collapsed'], 'true', '刷新后从偏好恢复收起状态')
    assert.equal(find(rt2.tree, (n) => n.props && n.props.className === 'pd-dock-track'), null, '恢复收起后不渲染进度轨')
    assert.equal(find(rt2.tree, (n) => n.props && n.props.className === 'pd-dock-collapse').props['aria-label'], '展开进度详情')
    assert.ok(find(rt2.tree, (n) => n.props && n.props.className === 'pd-dock-title'), '恢复收起后仍显示摘要标题')
  } finally {
    rt2.unmount()
  }
})

test('前沿遥测：渲染 token/缓存/工具/步骤/改动/节奏、健康雷达、子智能体逐个进度，并可从设置关闭', async () => {
  const now = Date.now()
  const server = makeServer({
    live: {
      state: 'running', stateLabel: '进行中', percent: 64, phase: 'coding', phaseLabel: '编码实现中', turnNo: 3, auto: true,
      progressBasis: 'todo', todoDone: 2, todoTotal: 3, todoNow: '升级进度条视觉',
      turnStartedAt: new Date(now - 180000).toISOString(),
      etaAt: new Date(now + 600000).toISOString(), etaMs: 600000, etaText: '预计 10 分钟后完成', etaConfidence: 'high',
      telemetry: {
        tokens: { input: 900, output: 5200, cacheRead: 4100, cacheWrite: 100, context: 5000 },
        cacheHitRate: 0.82,
        tools: { calls: 9, errors: 2, errorRate: 0.222, repeated: null },
        steps: 12,
        code: { edits: 3, files: 2, linesAdded: 120, linesRemoved: 14 }
      },
      pace: { samples: 4, avgMs: 125000, lastMs: 90000, trend: 'faster', confidence: 'high' },
      health: { score: 85, level: 'notice', signals: [{ key: 'error-rate', tone: 'warn', label: '失败率偏高', detail: '2/9 次工具调用失败' }] },
      agents: [
        { id: 'a1', label: '排版工程师', state: 'running', stateLabel: '进行中', phaseLabel: '编码实现中', percent: 45, active: true },
        { id: 'a2', label: '测试工程师', state: 'ended', stateLabel: '已结束', percent: 100, active: false }
      ],
      agentTotal: 2, agentActive: 1
    },
    title: '前沿遥测任务'
  })
  const storage = memoryStorage()
  const { registrations, kit } = loadPlugin(server.fetchImpl, undefined, storage)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-tel' })
  await flush()
  try {
    const metric = (k) => find(rt.tree, (n) => n.props && n.props['data-metric'] === k)
    for (const k of ['tokens', 'cache', 'tools', 'steps', 'code', 'pace']) assert.ok(metric(k), '应渲染遥测项 ' + k)
    assert.match(textOf(metric('tokens')), /5\.2k tok/)
    assert.match(textOf(metric('cache')), /82%/)
    assert.equal(metric('tools').props['data-tool-errors'], 2)
    assert.match(String(metric('tools').props.className), /is-err/)
    assert.match(textOf(metric('tool'+'s')), /失败 2/)
    assert.match(textOf(metric('code')), /\+120 \/ −14 行/)
    assert.equal(metric('pace').props['data-pace-trend'], 'faster')
    assert.match(textOf(metric('pace')), /加快/)

    const health = find(rt.tree, (n) => n.props && n.props['data-health'])
    assert.ok(health, '应渲染健康徽标')
    assert.equal(health.props['data-health'], 'notice')
    assert.match(String(health.props.className), /is-notice/)
    assert.match(textOf(health), /失败率偏高/)
    const sig = find(rt.tree, (n) => n.props && n.props['data-signal'] === 'error-rate')
    assert.ok(sig, '应渲染健康提醒信号')
    assert.match(String(sig.props.className), /is-warn/)
    assert.match(textOf(sig), /2\/9 次工具调用失败/)

    const agents = find(rt.tree, (n) => n.props && n.props['data-agent'] === undefined ? false : n.props['data-agent'] === 'a1')
    assert.ok(agents, '应渲染子智能体 a1 卡片')
    assert.match(String(agents.props.className), /is-active/)
    assert.match(textOf(agents), /排版工程师/)
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-agent'] === 'a2').props['data-agent-state'], 'ended')
    const eta = find(rt.tree, (n) => n.props && n.props['data-eta-confidence'])
    assert.ok(eta, 'ETA 应带置信度标记')
    assert.equal(eta.props['data-eta-confidence'], '高')
    assert.match(eta.props.title, /置信度：高/)

    // 设置面板关闭「本轮遥测」与「健康信号」后，对应区块消失、子智能体逐个进度也随 showAgents 关闭。
    const gear = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear')
    gear.props.onClick({})
    await flush()
    find(rt.tree, (n) => n.props && n.props['data-pref'] === 'showTelemetry').props.onClick({})
    await flush()
    assert.equal(metric('tokens'), null, '关闭遥测后不再渲染遥测条')
    find(rt.tree, (n) => n.props && n.props['data-pref'] === 'showHealth').props.onClick({})
    await flush()
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-health']), null, '关闭健康信号后不再渲染徽标与提醒')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-signal']), null)
    find(rt.tree, (n) => n.props && n.props['data-pref'] === 'showAgents').props.onClick({})
    await flush()
    assert.equal(find(rt.tree, (n) => n.props && String(n.props.className || '').includes('pd-dock-agents-row')), null, '关闭子智能体后不再渲染逐个进度')
  } finally {
    rt.unmount()
  }
})

test('会话控制按钮：运行中显示暂停/终止，点击后 POST /control、等待期间禁用、成功后刷新实况并出现继续', async () => {
  let releaseControl
  const controlGate = new Promise((resolve) => { releaseControl = resolve })
  const live = {
    state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, todoDone: 1, todoTotal: 2,
    control: { available: true, canPause: true, canTerminate: true, canContinue: false, pendingHuman: 0 }
  }
  const calls = []
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    calls.push({ url, method, body: o.body })
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: 'sid-ctl', title: '受控会话', live: JSON.parse(JSON.stringify(live)), control: JSON.parse(JSON.stringify(live.control)) }) })
    }
    if (method === 'POST' && url.includes('/plugins/dsh-session-progress/control')) {
      return controlGate.then(() => ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'pause', state: 'paused', via: 'pause', report: { goalPaused: false, subagentsInterrupted: 0, wakeMessagesCleared: 0, clearedQueued: 0, rounds: 1, degraded: [], errors: [] } }) }))
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, kit } = loadPlugin(fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-ctl' })
  await flush()
  try {
    const pause = find(rt.tree, (n) => n.props && n.props['data-control'] === 'pause')
    const term = find(rt.tree, (n) => n.props && n.props['data-control'] === 'terminate')
    assert.ok(pause && term, '运行中应显示暂停与终止按钮')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-control'] === 'continue'), null, '运行中不显示继续')
    assert.equal(textOf(pause), '暂停')
    assert.equal(textOf(term), '终止')
    assert.equal(pause.props.disabled, false)
    assert.equal(rt.tree.props['data-state'], 'running')
    pause.props.onClick()
    await flush(5)
    const post = calls.find((c) => c.method === 'POST')
    assert.ok(post, '点击暂停应 POST /control')
    assert.match(post.url, /\/plugins\/dsh-session-progress\/control$/)
    assert.deepEqual(JSON.parse(post.body), { sessionId: 'sid-ctl', action: 'pause' })
    const busyPause = find(rt.tree, (n) => n.props && n.props['data-control'] === 'pause')
    assert.equal(busyPause.props.disabled, true, '等待期间按钮禁用，防重复点击')
    assert.equal(textOf(busyPause), '暂停中…')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-control'] === 'terminate').props.disabled, true, '同一时刻只允许一个控制动作')
    const liveBefore = calls.filter((c) => c.method === 'GET' && c.url.includes('/live')).length
    live.state = 'stopped'; live.stateLabel = '已暂停'; live.control = { available: true, canPause: false, canTerminate: false, canContinue: true, pendingHuman: 0 }
    releaseControl()
    await flush(30)
    assert.ok(calls.filter((c) => c.method === 'GET' && c.url.includes('/live')).length > liveBefore, '控制成功后应强制刷新一次 /live')
    assert.equal(rt.tree.props['data-state'], 'stopped')
    const cont = find(rt.tree, (n) => n.props && n.props['data-control'] === 'continue')
    assert.ok(cont, '暂停后应出现继续按钮')
    assert.equal(textOf(cont), '继续')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-control'] === 'pause'), null, '暂停后不再显示暂停按钮')
    cont.props.onClick()
    await flush(10)
    const posts = calls.filter((c) => c.method === 'POST')
    assert.equal(posts.length, 2)
    assert.deepEqual(JSON.parse(posts[1].body), { sessionId: 'sid-ctl', action: 'continue' })
  } finally {
    rt.unmount()
  }
})

test('错误诊断与继续：失败实况渲染错误码/原因/结论/结论徽标，可重试错误按钮为「重试并继续」，控制失败给出明确错误', async () => {
  const live = {
    state: 'failed', stateLabel: '本轮失败', percent: 60, turnNo: 3, endKind: 'error', endError: '429 Too Many Requests',
    diagnosis: {
      kind: 'error', code: 'RATE_LIMIT', title: '模型服务限流',
      cause: '模型服务返回限流（429 Too Many Requests）',
      conclusion: '稍等片刻后重试；插件会走原生重试', verdict: '可重试', retryable: true, actions: ['retry']
    },
    control: { available: true, canPause: false, canTerminate: false, canContinue: true, pendingHuman: 0 }
  }
  let failNext = true
  const calls = []
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    calls.push({ url, method, body: o.body })
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: 'sid-fail', title: '失败会话', live: JSON.parse(JSON.stringify(live)), control: JSON.parse(JSON.stringify(live.control)) }) })
    }
    if (method === 'POST' && url.includes('/plugins/dsh-session-progress/control')) {
      if (failNext) return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ ok: false, code: 'pending', message: '该会话正在执行另一个控制操作，请稍候再试' }) })
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'continue', state: 'running', via: 'native-retry', report: {} }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, kit } = loadPlugin(fetchImpl)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-fail' })
  await flush()
  try {
    assert.equal(rt.tree.props['data-state'], 'failed')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-control'] === 'pause'), null, '失败后不显示暂停')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-control'] === 'terminate'), null, '失败后不显示终止')
    const diagBox = find(rt.tree, (n) => n.props && String(n.props.className || '').includes('pd-dock-diag'))
    assert.ok(diagBox, '失败实况应渲染诊断块')
    assert.equal(diagBox.props['data-diag-code'], 'RATE_LIMIT')
    assert.equal(diagBox.props['data-diag-kind'], 'error')
    const dtxt = textOf(diagBox)
    assert.match(dtxt, /RATE_LIMIT/)
    assert.match(dtxt, /模型服务限流/)
    assert.match(dtxt, /原因/)
    assert.match(dtxt, /模型服务返回限流（429 Too Many Requests）/)
    assert.match(dtxt, /结论/)
    assert.match(dtxt, /稍等片刻后重试/)
    assert.match(dtxt, /可重试/)
    const cont = find(rt.tree, (n) => n.props && n.props['data-control'] === 'continue')
    assert.ok(cont, '失败且可继续时应出现继续按钮')
    assert.equal(textOf(cont), '重试并继续')
    cont.props.onClick()
    await flush(10)
    const alert = find(rt.tree, (n) => n.props && n.props.role === 'alert')
    assert.ok(alert, '控制失败应给出可见错误')
    assert.match(textOf(alert), /该会话正在执行另一个控制操作/)
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1)
    assert.deepEqual(JSON.parse(calls.find((c) => c.method === 'POST').body), { sessionId: 'sid-fail', action: 'continue' })
    // 第二次成功：实况变为运行中，刷新后显示暂停/终止且诊断块消失
    failNext = false
    live.state = 'running'; live.stateLabel = '进行中'; live.diagnosis = undefined
    live.control = { available: true, canPause: true, canTerminate: true, canContinue: false, pendingHuman: 0 }
    find(rt.tree, (n) => n.props && n.props['data-control'] === 'continue').props.onClick()
    await flush(30)
    assert.equal(rt.tree.props['data-state'], 'running')
    assert.ok(find(rt.tree, (n) => n.props && n.props['data-control'] === 'pause'), '继续成功后回到运行中，显示暂停')
    assert.equal(find(rt.tree, (n) => n.props && String(n.props.className || '').includes('pd-dock-diag')), null, '恢复运行后不再显示错误诊断')
    assert.equal(find(rt.tree, (n) => n.props && n.props.role === 'alert'), null, '成功操作后错误提示清除')
  } finally {
    rt.unmount()
  }
})

test('轮末提示条：失败轮显示错误码、原因与结论，「重试并继续」按钮可控制；暂停轮显示「本轮已暂停」与「继续」', async () => {
  const summaries = {
    3: {
      state: 'failed', stateLabel: '本轮失败', turnNo: 3, endKind: 'error', endError: '401 Unauthorized',
      diagnosis: { kind: 'error', code: 'AUTH', title: '模型凭据无效', cause: '模型服务返回 401 Unauthorized', conclusion: '到「设置 → 模型」检查并更新 API Key 后重试', verdict: '需先处理', retryable: false, actions: ['fix-credential'] }
    },
    4: {
      state: 'stopped', stateLabel: '已暂停', turnNo: 4, endKind: 'aborted',
      diagnosis: { kind: 'aborted', code: 'PAUSED_BY_USER', title: '已暂停', cause: '用户点击了「暂停」', conclusion: '点「继续」从断点接着做', verdict: '可继续', retryable: false, actions: ['continue'] }
    }
  }
  const calls = []
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    calls.push({ url, method, body: o.body })
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/turn')) {
      const m = /[?&]turn=(\d+)/.exec(url)
      const t = m ? Number(m[1]) : 0
      const summary = summaries[t]
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, found: !!summary, summary, control: { available: true, canPause: false, canTerminate: false, canContinue: !!summary && summary.state !== 'running', pendingHuman: 0 } }) })
    }
    if (method === 'POST' && url.includes('/plugins/dsh-session-progress/control')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'continue', state: 'running', via: 'text-continue', report: {} }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, kit } = loadPlugin(fetchImpl)
  const tail = registrations['conversation.chat.turnTail']
  assert.ok(tail && typeof tail.comp === 'function', '应注册 conversation.chat.turnTail')
  // 失败轮
  const rt = mount(kit, tail.comp, { sessionId: 'sid-tail', turn: { turn: 3 } })
  await flush()
  try {
    assert.ok(rt.tree, '失败轮应渲染轮末提示条')
    assert.equal(rt.tree.props['data-state'], 'failed')
    assert.match(rt.tree.props.className, /pd-turn-end-bad/)
    const txt = textOf(rt.tree)
    assert.match(txt, /本轮任务出错/)
    assert.match(txt, /AUTH/)
    assert.match(txt, /原因/)
    assert.match(txt, /模型服务返回 401 Unauthorized/)
    assert.match(txt, /结论/)
    assert.match(txt, /到「设置 → 模型」检查并更新 API Key 后重试/)
    assert.match(txt, /需先处理/)
    const btn = find(rt.tree, (n) => n.props && n.props['data-control'] === 'continue')
    assert.ok(btn, '失败轮应显示继续按钮')
    assert.equal(textOf(btn), '继续', '不可重试的错误不写「重试并继续」')
    btn.props.onClick()
    await flush(10)
    const posts = calls.filter((c) => c.method === 'POST')
    assert.equal(posts.length, 1)
    assert.deepEqual(JSON.parse(posts[0].body), { sessionId: 'sid-tail', action: 'continue' })
    assert.ok(calls.filter((c) => c.method === 'GET' && c.url.includes('/turn')).length >= 2, '继续成功后应重新拉取该轮小结')
  } finally {
    rt.unmount()
  }
  // 暂停轮
  const rt2 = mount(kit, tail.comp, { sessionId: 'sid-tail', turn: { turn: 4 } })
  await flush()
  try {
    assert.ok(rt2.tree, '暂停轮应渲染轮末提示条')
    assert.equal(rt2.tree.props['data-state'], 'stopped')
    assert.match(rt2.tree.props.className, /pd-turn-end-hold/)
    const txt = textOf(rt2.tree)
    assert.match(txt, /本轮已暂停/)
    assert.match(txt, /PAUSED_BY_USER/)
    assert.match(txt, /已暂停：点「继续」从断点接着做/)
    const btn = find(rt2.tree, (n) => n.props && n.props['data-control'] === 'continue')
    assert.ok(btn)
    assert.equal(textOf(btn), '继续')
  } finally {
    rt2.unmount()
  }
})

test('三套动效皮肤：极光流 / 点阵星云 / 液态金属可在设置里切换并持久化，各自渲染画布或纯 CSS 外观', async () => {
  const storage = memoryStorage()
  const server = makeServer({
    live: { state: 'running', stateLabel: '进行中', percent: 46, phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, todoDone: 1, todoTotal: 3, todoNow: '写皮肤测试' }
  })
  const first = loadPlugin(server.fetchImpl, undefined, storage)
  const dock = first.registrations['conversation.input.dock']
  const rt = mount(first.kit, dock.comp, { sessionId: 'sid-skin' })
  await flush()
  try {
    assert.equal(rt.tree.props['data-pd-theme'], 'auto', '默认仍是跟随 DSH')
    assert.equal(find(rt.tree, (n) => n.type === 'canvas'), null, '默认皮肤不创建画布')
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear').props.onClick({})
    await flush()
    const labels = { aurora: '极光流', matrix: '点阵星云', chrome: '液态金属' }
    for (const key of Object.keys(labels)) {
      const btn = find(rt.tree, (n) => n.props && n.props['data-theme'] === key)
      assert.ok(btn, '设置面板应提供皮肤 ' + key)
      assert.match(textOf(btn), new RegExp(labels[key]))
    }

    // A 极光流：data-pd-theme=aurora，出现 aria-hidden 的 aurora 画布，并真的调用了 2D 绘制（光晕/波带/描边）
    find(rt.tree, (n) => n.props && n.props['data-theme'] === 'aurora').props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-pd-theme'], 'aurora')
    let canvas = find(rt.tree, (n) => n.type === 'canvas')
    assert.ok(canvas, '极光流皮肤应渲染画布')
    assert.equal(canvas.props.className, 'pd-dock-fx pd-dock-fx-aurora')
    assert.equal(canvas.props['aria-hidden'], 'true', '装饰画布必须对无障碍隐藏')
    assert.equal(first.kit.canvasState.canvases.length, 1)
    assert.ok(first.kit.canvasState.canvases[0].width > 0 && first.kit.canvasState.canvases[0].height > 0, '画布按测量尺寸初始化')
    assert.ok(first.kit.canvasState.calls.includes('clearRect'), '启动时先清屏')
    assert.ok(first.kit.canvasState.calls.includes('radial'), '极光流画弥散光晕')
    assert.ok(first.kit.canvasState.calls.includes('linear'), '极光流画渐变波带')
    assert.ok(first.kit.canvasState.calls.filter((c) => c === 'stroke').length >= 3, '三条波带各有一条波峰描边')

    // B 点阵星云：同一挂载点换成 matrix 画布，开始画旋转星点（大量 fillRect，但不再是规则点阵网格）
    find(rt.tree, (n) => n.props && n.props['data-theme'] === 'matrix').props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-pd-theme'], 'matrix')
    canvas = find(rt.tree, (n) => n.type === 'canvas')
    assert.ok(canvas)
    assert.equal(canvas.props.className, 'pd-dock-fx pd-dock-fx-matrix')
    assert.equal(first.kit.canvasState.canvases.length, 2)
    const rectCount = first.kit.canvasState.calls.filter((c) => c === 'fillRect').length
    assert.ok(rectCount > 100, '点阵星云绘制了大量星点（实际 ' + rectCount + ' 次 fillRect）')

    // C 液态金属：纯 CSS 皮肤，不创建画布
    find(rt.tree, (n) => n.props && n.props['data-theme'] === 'chrome').props.onClick({})
    await flush()
    assert.equal(rt.tree.props['data-pd-theme'], 'chrome')
    assert.equal(find(rt.tree, (n) => n.type === 'canvas'), null, '液态金属靠 CSS 渐变/扫光实现，不创建画布')
    assert.equal(first.kit.canvasState.canvases.length, 2)
    assert.equal(JSON.parse(storage.data['dsh-session-progress:prefs:v1']).theme, 'chrome', '皮肤选择写入偏好')
  } finally {
    rt.unmount()
  }
  // 样式表随插件注入：三套皮肤的选择器与减少动效保护都在
  const css = first.createdStyles.map((el) => el.textContent).join('\n')
  assert.match(css, /\.pd-dock\[data-pd-theme="aurora"\] \.pd-dock-bar\{/)
  assert.match(css, /\.pd-dock\[data-pd-theme="matrix"\] \.pd-dock-bar\{/)
  assert.match(css, /\.pd-dock\[data-pd-theme="chrome"\] \.pd-dock-bar\{/)
  assert.match(css, /@keyframes pd-aurora-spin/)
  assert.match(css, /@keyframes pd-chrome-sweep/)
  assert.match(css, /\.pd-dock-bar > \.pd-dock-fx\{position:absolute/)
  assert.match(css, /prefers-reduced-motion: reduce\)\{[\s\S]*pd-dock\[data-pd-theme="aurora"\] \.pd-dock-bar/)
  // 重新加载插件（刷新页面）：上次选的液态金属皮肤保留
  const second = loadPlugin(server.fetchImpl, undefined, storage)
  const rt2 = mount(second.kit, second.registrations['conversation.input.dock'].comp, { sessionId: 'sid-skin' })
  await flush()
  try {
    assert.equal(rt2.tree.props['data-pd-theme'], 'chrome', '刷新后仍是液态金属皮肤')
    assert.equal(find(rt2.tree, (n) => n.type === 'canvas'), null)
  } finally {
    rt2.unmount()
  }
  // 旧偏好（含未知主题键）回退 auto 并正常渲染
  const legacy = memoryStorage()
  legacy.setItem('dsh-session-progress:prefs:v1', JSON.stringify({ theme: 'neon-unknown', showEta: true }))
  const third = loadPlugin(server.fetchImpl, undefined, legacy)
  const rt3 = mount(third.kit, third.registrations['conversation.input.dock'].comp, { sessionId: 'sid-skin' })
  await flush()
  try {
    assert.equal(rt3.tree.props['data-pd-theme'], 'auto', '未知主题键回退跟随 DSH')
  } finally {
    rt3.unmount()
  }
})

test('四套低亮动效主题：日蚀 / 深海 / 夜莓 / 青瓷可切换、持久化，各有独立画布与排版；旧主题已移除', async () => {
  const storage = memoryStorage()
  const server = makeServer({
    live: { state: 'running', stateLabel: '进行中', percent: 63, phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, todoDone: 2, todoTotal: 3, todoNow: '验证四套设计主题' }
  })
  const first = loadPlugin(server.fetchImpl, undefined, storage)
  const rt = mount(first.kit, first.registrations['conversation.input.dock'].comp, { sessionId: 'sid-design-themes' })
  await flush()
  const labels = { eclipse: '日蚀', abyss: '深海', velvet: '夜莓', celadon: '青瓷' }
  try {
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear').props.onClick({})
    await flush()
    for (const key of Object.keys(labels)) {
      const btn = find(rt.tree, (n) => n.props && n.props['data-theme'] === key)
      assert.ok(btn, '设置面板应提供设计主题 ' + key)
      assert.match(textOf(btn), new RegExp(labels[key]))
    }
    for (const key of Object.keys(labels)) {
      find(rt.tree, (n) => n.props && n.props['data-theme'] === key).props.onClick({})
      await flush()
      assert.equal(rt.tree.props['data-pd-theme'], key)
      const canvas = find(rt.tree, (n) => n.type === 'canvas')
      assert.ok(canvas, key + ' 应渲染自有动效画布')
      assert.equal(canvas.props.className, 'pd-dock-fx pd-dock-fx-' + key)
      assert.equal(canvas.props['aria-hidden'], 'true')
      assert.equal(JSON.parse(storage.data['dsh-session-progress:prefs:v1']).theme, key)
    }
  } finally {
    rt.unmount()
  }

  const css = first.createdStyles.map((el) => el.textContent).join('\n')
  for (const key of Object.keys(labels)) {
    assert.match(css, new RegExp('\\.pd-dock\\[data-pd-theme="' + key + '"\\] \\.pd-dock-bar\\{'))
    assert.match(css, new RegExp('\\.pd-dock\\[data-pd-theme="' + key + '"\\] \\.pd-dock-title\\{[\\s\\S]*?font-family:var\\(--pd-font-display\\)'))
    assert.match(css, new RegExp('\\.pd-dock\\[data-pd-theme="' + key + '"\\] \\.pd-dock-pct\\{[\\s\\S]*?font-size:var\\(--pd-fs-'))
    assert.match(css, new RegExp('\\.pd-dock\\[data-pd-theme="' + key + '"\\] \\.pd-dock-track\\{[\\s\\S]*?height:'))
  }
  // 被否决的四套主题与暖纸主题彻底移除；旧的 CSS 扫光 / 颗粒 / 流光 / 扫描动画也不应残留。
  for (const key of ['editorial', 'noir', 'sorbet', 'acid', 'paper']) {
    assert.doesNotMatch(css, new RegExp('data-pd-theme="' + key + '"'), '已移除主题 ' + key + ' 不应残留样式')
  }
  for (const name of ['pd-editorial-sheen', 'pd-noir-grain', 'pd-noir-sheen', 'pd-sorbet-float', 'pd-sorbet-drift', 'pd-sorbet-sheen', 'pd-acid-scan']) {
    assert.doesNotMatch(css, new RegExp('@keyframes ' + name), '旧主题动画 ' + name + ' 不应残留')
  }
  assert.doesNotMatch(CLIENT_SRC, /editorial|noir|sorbet|acid/, '客户端源码不应再包含旧主题键')
  assert.doesNotMatch(CLIENT_SRC, /纸刊|午夜场|汽水|青柠信号|暖纸/, '客户端源码不应再包含已移除的主题名称')
  // 点阵星云改写为画布星空：不再使用规则点阵 / 扫描带 / 进度前沿竖线，也没有 CSS 闪动。
  assert.match(css, /\.pd-dock\[data-pd-theme="matrix"\] \.pd-dock-bar\{[\s\S]*?border-radius:clamp\(13px,calc\(var\(--pd-font-base\) \* 1\.02\),18px\)/)
  assert.doesNotMatch(css, /@keyframes pd-matrix-blink/)
  for (const fn of ['drawMatrixSkin', 'drawEclipseSkin', 'drawAbyssSkin', 'drawVelvetSkin', 'drawCeladonSkin']) {
    assert.match(CLIENT_SRC, new RegExp('function ' + fn + '\\('))
  }
  assert.match(css, /prefers-reduced-motion: reduce\)\{/)
  assert.match(css, /\.pd-dock-themes\{[\s\S]*?grid-template-columns:repeat\(auto-fit,minmax\(min\(8\.8em,100%\),1fr\)\)/)
  assert.doesNotMatch(css, /font-size:\s*[0-9.]+px/, '新增主题不得写死像素字号')

  const second = loadPlugin(server.fetchImpl, undefined, storage)
  const rt2 = mount(second.kit, second.registrations['conversation.input.dock'].comp, { sessionId: 'sid-design-themes' })
  await flush()
  try {
    assert.equal(rt2.tree.props['data-pd-theme'], 'celadon', '刷新后保留上次选择的设计主题')
  } finally {
    rt2.unmount()
  }
})

// ---------------------------------------------------------------------------
// 动效画布性能（共享 rAF / 页面隐藏停帧 / 离屏跳帧）
// ---------------------------------------------------------------------------

function makeFxExtras() {
  const raf = { seq: 0, calls: 0, pending: new Map(), cancelled: [] }
  const ioInstances = []
  class FakeIO {
    constructor(cb) { this.cb = cb; this.targets = []; ioInstances.push(this) }
    observe(el) { this.targets.push(el) }
    disconnect() { this.disconnected = true }
    emit(isIntersecting) { this.cb([{ isIntersecting, target: this.targets[0] }]) }
  }
  const extras = {
    requestAnimationFrame(fn) { raf.calls++; const id = ++raf.seq; raf.pending.set(id, fn); return id },
    cancelAnimationFrame(id) { raf.cancelled.push(id); raf.pending.delete(id) },
    matchMedia() { return { matches: false } },
    IntersectionObserver: FakeIO
  }
  // 手动跑一帧：取出最早挂起的回调并执行
  function runFrame(ts) {
    const first = Array.from(raf.pending.keys())[0]
    if (first === undefined) return false
    const fn = raf.pending.get(first)
    raf.pending.delete(first)
    fn(ts)
    return true
  }
  return { raf, ioInstances, extras, runFrame }
}

function makeFxFetch() {
  return (url) => {
    const m = /[?&]sessionId=([^&]+)/.exec(String(url))
    const sid = m ? decodeURIComponent(m[1]) : ''
    return Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({
        ok: true, sessionId: sid, title: '',
        live: { state: 'running', stateLabel: '进行中', percent: 30, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1 }
      })
    })
  }
}

test('动效画布性能：多个进度条共用同一个 rAF 循环（不再每个画布各起一个），全部卸载后取消挂起帧并停调度', async () => {
  const storage = memoryStorage()
  storage.setItem('dsh-session-progress:prefs:v1', JSON.stringify({ theme: 'aurora' }))
  const { raf, extras, runFrame } = makeFxExtras()
  const env = loadPlugin(makeFxFetch(), undefined, storage, undefined, extras)
  const dock = env.registrations['conversation.input.dock']
  const rtA = mount(env.kit, dock.comp, { sessionId: 'sid-fx-a' })
  await flush()
  try {
    const canvasA = find(rtA.tree, (n) => n.type === 'canvas')
    assert.ok(canvasA, '极光流皮肤应渲染画布')
    assert.equal(canvasA.props.className, 'pd-dock-fx pd-dock-fx-aurora')
    assert.equal(raf.calls, 1, '第一个画布启动共享循环')
    assert.equal(raf.pending.size, 1)

    const rtB = mount(env.kit, dock.comp, { sessionId: 'sid-fx-b' })
    await flush()
    assert.ok(find(rtB.tree, (n) => n.type === 'canvas'))
    assert.equal(raf.calls, 1, '第二个画布复用同一个 rAF 循环，不再各自 new 一个')
    assert.equal(raf.pending.size, 1, '任一时刻全局只挂起一帧')

    const clears = () => env.kit.canvasState.calls.filter((c) => c === 'clearRect').length
    // 第一帧只建立时间基线（dt=0，不绘制），第二帧间隔 40ms 才真正出画
    assert.equal(runFrame(1000), true)
    assert.equal(raf.pending.size, 1, '一帧结束后只续排一帧（不是每画布一帧）')
    assert.equal(raf.calls, 2, '一帧只触发一次新的 rAF 申请')
    const before = clears()
    assert.equal(runFrame(1040), true)
    assert.equal(raf.pending.size, 1)
    assert.equal(raf.calls, 3, '第二帧仍只申请一次新的 rAF')
    assert.ok(clears() - before >= 2, '共享循环一帧内驱动两个画布各绘制一次（实际新增清屏 ' + (clears() - before) + ' 次）')

    // 卸载 A：循环继续为 B 服务
    rtA.unmount()
    assert.equal(raf.pending.size, 1, '卸载一个画布后另一个仍在调度')
    // 卸载 B：取消挂起帧，不留下空转的 rAF
    rtB.unmount()
    assert.equal(raf.pending.size, 0, '全部卸载后不应留有挂起帧')
    assert.ok(raf.cancelled.length >= 1, '全部卸载时应 cancelAnimationFrame')
    assert.equal(raf.calls, 3, '全部卸载后不再申请新帧')
    assert.equal((env.docListeners.get('visibilitychange') || new Set()).size, 0, '最后一个画布卸载后解绑 visibilitychange')
  } finally {
    rtA.unmount()
  }
})

test('动效画布性能：页面隐藏时停止动画循环（cancelAnimationFrame），可见后恢复；减少动效模式不建循环', async () => {
  const storage = memoryStorage()
  storage.setItem('dsh-session-progress:prefs:v1', JSON.stringify({ theme: 'matrix' }))
  const { raf, extras, runFrame } = makeFxExtras()
  const env = loadPlugin(makeFxFetch(), undefined, storage, undefined, extras)
  const dock = env.registrations['conversation.input.dock']
  const rt = mount(env.kit, dock.comp, { sessionId: 'sid-fx-vis' })
  await flush()
  try {
    assert.ok(find(rt.tree, (n) => n.type === 'canvas' && n.props.className === 'pd-dock-fx pd-dock-fx-matrix'))
    assert.equal(raf.pending.size, 1)
    const pendingId = Array.from(raf.pending.keys())[0]
    env.doc.visibilityState = 'hidden'
    env.fireDoc('visibilitychange')
    assert.equal(raf.pending.size, 0, '隐藏后不再挂起动画帧')
    assert.ok(raf.cancelled.includes(pendingId), '隐藏时取消了已排队的帧')
    const callsHidden = raf.calls
    assert.equal(runFrame(2000), false, '隐藏期间没有可跑的帧')
    assert.equal(raf.calls, callsHidden, '隐藏期间不会排新帧')
    env.doc.visibilityState = 'visible'
    env.fireDoc('visibilitychange')
    assert.equal(raf.pending.size, 1, '回到可见后恢复调度')
    assert.equal(raf.calls, callsHidden + 1)
    // 模拟一帧：点阵照常绘制
    const fills = env.kit.canvasState.calls.filter((c) => c === 'fillRect').length
    runFrame(3000) // 时间基线
    runFrame(3040) // 间隔 40ms → 出画
    assert.ok(env.kit.canvasState.calls.filter((c) => c === 'fillRect').length > fills, '恢复后一帧内继续绘制点阵')
  } finally {
    rt.unmount()
  }
  assert.equal((env.docListeners.get('visibilitychange') || new Set()).size, 0)

  // prefers-reduced-motion: reduce → 只画静态一帧，不申请 rAF
  const { raf: raf2, extras: extras2 } = makeFxExtras()
  extras2.matchMedia = () => ({ matches: true })
  const env2 = loadPlugin(makeFxFetch(), undefined, storage, undefined, extras2)
  const rt2 = mount(env2.kit, env2.registrations['conversation.input.dock'].comp, { sessionId: 'sid-fx-reduced' })
  await flush()
  try {
    assert.ok(find(rt2.tree, (n) => n.type === 'canvas'))
    assert.equal(raf2.calls, 0, '减少动效模式不启动动画循环')
    assert.ok(env2.kit.canvasState.calls.includes('fillRect'), '仍绘制一帧静态画面')
  } finally {
    rt2.unmount()
  }
})

test('动效画布性能：IntersectionObserver 判定离屏的画布跳过绘制，回到视口自动恢复', async () => {
  const storage = memoryStorage()
  storage.setItem('dsh-session-progress:prefs:v1', JSON.stringify({ theme: 'aurora' }))
  const { raf, ioInstances, extras, runFrame } = makeFxExtras()
  const env = loadPlugin(makeFxFetch(), undefined, storage, undefined, extras)
  const dock = env.registrations['conversation.input.dock']
  const rtA = mount(env.kit, dock.comp, { sessionId: 'sid-fx-io-a' })
  await flush()
  const rtB = mount(env.kit, dock.comp, { sessionId: 'sid-fx-io-b' })
  await flush()
  try {
    assert.equal(ioInstances.length, 2, '每个动效画布向共享的 IntersectionObserver 机制登记一个观察器')
    // 两个画布都滚出视口：等挂起帧跑完后不再续排
    ioInstances[0].emit(false)
    ioInstances[1].emit(false)
    assert.equal(runFrame(1000), true, '已挂起的一帧仍会执行')
    assert.equal(raf.pending.size, 0, '全部离屏后不再续排动画帧')
    const callsWhenOffscreen = raf.calls
    assert.equal(raf.calls, callsWhenOffscreen)

    // A 回到视口：恢复调度；一帧只画 A，离屏的 B 被跳过
    ioInstances[0].emit(true)
    assert.equal(raf.pending.size, 1, '有画布回到视口后恢复调度')
    const clears = () => env.kit.canvasState.calls.filter((c) => c === 'clearRect').length
    const before = clears()
    assert.equal(runFrame(2000), true) // 时间基线（离屏期间时间已重置）
    assert.equal(runFrame(2050), true) // 间隔 50ms → 出画
    assert.equal(clears() - before, 1, '一帧只绘制在视口内的 A（离屏的 B 被跳过，实际清屏 ' + (clears() - before) + ' 次）')
    assert.equal(raf.pending.size, 1, 'A 仍在视口内，继续续排')
  } finally {
    rtA.unmount()
    rtB.unmount()
  }
  assert.equal(raf.pending.size, 0)
})

test('三套动效皮肤不劫持控制与无障碍：画布 aria-hidden、控制按钮与诊断块原样渲染，暂停态可一键继续', async () => {
  const storage = memoryStorage()
  storage.setItem('dsh-session-progress:prefs:v1', JSON.stringify({ theme: 'aurora' }))
  const calls = []
  const live = {
    state: 'stopped', stateLabel: '已暂停', percent: 62, turnNo: 3, todoDone: 2, todoTotal: 3,
    diagnosis: { kind: 'interrupted', code: 'PAUSED_BY_USER', retryable: false, title: '已暂停', cause: '用户在进度条上点了暂停', conclusion: '会话已停住，可从断点继续', verdict: '可继续' },
    control: { available: true, canControl: true, canPause: false, canTerminate: true, canContinue: true, pendingHuman: 0 }
  }
  const server = makeServer({ live })
  const wrapFetch = (url, o = {}) => {
    calls.push({ url, method: o.method || 'GET', body: o.body })
    if (url.includes('/control')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'terminate' }) })
    if ((o.method || 'GET') === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: 'sid-skin-ctl', title: '皮肤控制会话', live: JSON.parse(JSON.stringify(live)), control: JSON.parse(JSON.stringify(live.control)) }) })
    }
    return server.fetchImpl(url, o)
  }
  const { registrations, kit } = loadPlugin(wrapFetch, undefined, storage)
  const dock = registrations['conversation.input.dock']
  const rt = mount(kit, dock.comp, { sessionId: 'sid-skin-ctl' })
  await flush()
  try {
    assert.equal(rt.tree.props['data-pd-theme'], 'aurora')
    assert.equal(rt.tree.props['data-state'], 'stopped')
    assert.equal(rt.tree.props['data-session'], 'sid-skin-ctl')
    const bar = find(rt.tree, (n) => n.props && n.props.role === 'group' && n.props['aria-label'] === '会话进度')
    assert.ok(bar, '画布不影响卡片 role/aria-label')
    const canvas = find(rt.tree, (n) => n.type === 'canvas')
    assert.equal(canvas.props['aria-hidden'], 'true')
    // 画布是装饰层：没有文本、没有可点击角色
    assert.equal(canvas.props.role, undefined)
    assert.equal(canvas.props.onClick, undefined)
    const pauseBtn = find(rt.tree, (n) => n.props && n.props['data-control'] === 'pause')
    const termBtn = find(rt.tree, (n) => n.props && n.props['data-control'] === 'terminate')
    assert.equal(pauseBtn, null, '已暂停时不再显示暂停')
    assert.equal(termBtn, null, '只有运行中才显示终止')
    const contBtn = find(rt.tree, (n) => n.props && n.props['data-control'] === 'continue')
    assert.ok(contBtn, '已暂停时显示继续')
    assert.equal(textOf(contBtn), '继续')
    assert.equal(contBtn.props.title, '继续：无需在会话里输入命令，插件通过宿主公开接口从断点继续这一轮')
    const diag = find(rt.tree, (n) => n.props && /pd-dock-diag\b/.test(String(n.props.className)) && n.props['data-diag-code'] === 'PAUSED_BY_USER')
    assert.ok(diag, '极光皮肤下诊断块照常渲染')
    assert.match(textOf(diag), /原因/)
    assert.match(textOf(diag), /结论/)
    contBtn.props.onClick()
    await flush(30)
    const post = calls.find((c) => c.method === 'POST' && c.url.includes('/control'))
    assert.ok(post, '皮肤不改变控制通道：点继续仍走 POST /control')
    assert.deepEqual(JSON.parse(post.body), { sessionId: 'sid-skin-ctl', action: 'continue' })
  } finally {
    rt.unmount()
  }
})

test('主题字体与显示比例：复用 DSH 字体和内容字号，不再写死像素字号，并按容器宽度回退', async () => {
  const storage = memoryStorage()
  const server = makeServer({
    live: { state: 'running', stateLabel: '进行中', percent: 58, phase: 'coding', phaseLabel: '编码实现中', turnNo: 2, todoDone: 1, todoTotal: 3, todoNow: '验证大字号排版' }
  })
  const first = loadPlugin(server.fetchImpl, undefined, storage)
  const dock = first.registrations['conversation.input.dock']
  const rt = mount(first.kit, dock.comp, { sessionId: 'sid-type-scale' })
  await flush()
  try {
    assert.equal(rt.tree.props['data-pd-theme'], 'auto')
    assert.ok(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-bar'), '进度条正常挂载')
  } finally {
    rt.unmount()
  }
  const css = first.createdStyles.map((el) => el.textContent).join('\n')

  // 字体族与内容字号只读宿主公开变量；缺失时仍有可用回退
  assert.match(css, /\.pd-dock,\.pd-turn-end\{[\s\S]*?--pd-font-sans:var\(--dsw-font-family,var\(--dsh-font-family-text,inherit\)\)/)
  assert.match(css, /--pd-font-code:var\(--ds-font-family-code,var\(--dsh-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace\)/)
  assert.match(css, /--pd-font-base-host:clamp\(12px,var\(--dsh-content-font-size,14px\),18px\)/)
  assert.match(css, /--pd-font-base:var\(--pd-font-base-host\)/)
  assert.match(css, /\.pd-dock\{[\s\S]*?font-family:var\(--pd-font-sans\)/)

  // 进度条、轮末提示条和皮肤内不再有写死的字号；全部经 --pd-fs-* 换算
  assert.doesNotMatch(css, /font-size:\s*[0-9.]+px/, 'CSS 不应残留固定像素字号')
  assert.ok((css.match(/font-size:var\(--pd-fs-/g) || []).length >= 54, '原有字号声明全部换算为相对比例')
  assert.doesNotMatch(css, /font-family:\s*(?:ui-monospace|Consolas|"Cascadia)/, '等宽字体也应跟随宿主变量')

  // 宽度与宿主输入框对齐，并用自身容器宽度而不是窗口宽度做响应式回退
  assert.match(css, /width:calc\(100% - 2 \* var\(--dsh-composer-side-clearance, 16px\)\)/)
  assert.match(css, /max-width:var\(--dsh-composer-card-max-width, 912px\)/)
  assert.match(css, /container-type:inline-size/)
  assert.match(css, /@container \(min-width: 821px\)/)
  assert.match(css, /@container \(max-width: 820px\)/)
  assert.match(css, /@container \(max-width: 560px\)\{[\s\S]*?\.pd-dock-complexity\{display:none\}/)
  assert.match(css, /@container \(max-width: 430px\)\{[\s\S]*?\.pd-dock-settings-key\{flex-basis:100%;min-width:0;line-height:1\.4\}/)

  // 控件高度、皮肤内边距、百分比字号随基准比例变化，三套动效皮肤一并适配
  assert.match(css, /\.pd-dock-ctl-btn\{[^}]*height:var\(--pd-control\)/)
  assert.match(css, /\.pd-dock\[data-pd-theme="aurora"\] \.pd-dock-bar\{[\s\S]*?padding:calc\(var\(--pd-bar-py\) \+ 4px\)/)
  assert.match(css, /\.pd-dock\[data-pd-theme="matrix"\] \.pd-dock-bar\{[\s\S]*?border-radius:clamp\(13px,calc\(var\(--pd-font-base\) \* 1\.02\),18px\)/)
  assert.match(css, /\.pd-dock\[data-pd-theme="chrome"\] \.pd-dock-bar\{[\s\S]*?padding:calc\(var\(--pd-bar-py\) \+ 4px\)/)
  assert.match(css, /\.pd-dock\[data-pd-theme="aurora"\] \.pd-dock-pct\{[\s\S]*?font-size:var\(--pd-fs-pct-aurora\)/)
  assert.match(css, /\.pd-dock\[data-pd-theme="matrix"\] \.pd-dock-pct\{[\s\S]*?font-size:var\(--pd-fs-pct-/)
  assert.match(css, /\.pd-dock\[data-pd-theme="chrome"\] \.pd-dock-pct\{[\s\S]*?font-size:var\(--pd-fs-pct-chrome\)/)
})

test('目标带并入同一张进度胶囊：接管原生条、暂停/恢复、⋯ 菜单与清除二次确认都走 /control；关闭接管偏好即让位', async () => {
  const attrs = {}
  const docEl = { setAttribute(k, v) { attrs[k] = v }, removeAttribute(k) { delete attrs[k] } }
  const liveActive = { state: 'running', stateLabel: '进行中', percent: 10, turnNo: 12 }
  function makeGoal() {
    return {
      id: 'g-goal-1', revision: 3, objective: '完成目标带改造：比官方更好',
      phase: 'active', activation: 'armed', maxGoalRounds: 256, roundsStarted: 0,
      exhausted: false, blockedReason: null, canPause: true, canResume: false, canEdit: true, canClear: true
    }
  }
  let goal = makeGoal()
  const posts = []
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: 'sid-goal', title: '', live: liveActive, goal, control: null }) })
    }
    if (method === 'POST' && url.includes('/plugins/dsh-session-progress/control')) {
      const body = JSON.parse(o.body || '{}')
      posts.push(body)
      if (body.action === 'goal-pause') {
        goal = { ...goal, phase: 'paused', activation: 'disarmed', canPause: false, canResume: true }
      } else if (body.action === 'goal-resume') {
        goal = { ...goal, phase: 'active', activation: 'armed', canPause: true, canResume: false }
      } else if (body.action === 'goal-clear') {
        goal = null
      } else {
        return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ ok: false, code: 'bad-request', message: 'unexpected action' }) })
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: body.action, goal }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, kit, createdStyles } = loadPlugin(fetchImpl, undefined, memoryStorage(), docEl)
  assert.equal(registrations['conversation.input.dock:session-progress-goal'], undefined, '不再单独注册第二张目标卡片')
  assert.equal(registrations['conversation.input.dock'].meta.order, 20, '槽位里只剩进度条这一个注册')
  const reg = registrations['conversation.input.dock:session-progress-dock']
  assert.ok(reg && typeof reg.comp === 'function', '进度条注册仍然保留')
  assert.equal(reg.meta.order, 20)
  const rt = mount(kit, reg.comp, { sessionId: 'sid-goal' })
  await flush()
  const bandOf = () => find(rt.tree, (n) => n.props && typeof n.props.className === 'string' && /^pd-gb(\s|$)/.test(n.props.className))
  try {
    assert.ok(rt.tree, '运行中的会话照常渲染进度胶囊')
    assert.match(rt.tree.props.className, /\bpd-dock\b/)
    assert.equal(find(rt.tree, (n) => n.props && typeof n.props.className === 'string' && /^pd-goal(\s|$)/.test(n.props.className)), null, '不再有独立目标卡片')
    const band = bandOf()
    assert.ok(band, '目标带应渲染在进度胶囊内部')
    assert.match(band.props.className, /\bis-active\b/)
    assert.equal(band.props['data-goal-phase'], 'active')
    assert.equal(band.props['data-goal-activation'], 'armed')
    assert.equal(band.props['data-goal-action'], 'strip')
    const bar = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-bar')
    assert.ok(bar, '进度胶囊本体')
    const barKids = Array.isArray(bar.children) ? bar.children : [bar.children]
    assert.ok(barKids.includes(band), '目标带是同一张胶囊的子节点，不是另起的卡片')
    assert.ok(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-top'), '同一张胶囊的顶栏仍存在')
    const txt = textOf(rt.tree)
    assert.match(txt, /完成目标带改造：比官方更好/)
    assert.match(txt, /0\/256 轮/)
    assert.equal(find(band, (n) => n.props && n.props.style && n.props.style.width), null, '0 轮不画填充')
    const pauseBtn = find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'pause')
    assert.ok(pauseBtn, '活动目标应有暂停按钮')
    assert.match(pauseBtn.props.className, /\bis-pause\b/)
    assert.match(textOf(pauseBtn), /暂停目标/)
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'resume'), null)
    const moreBtn = find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more')
    assert.ok(moreBtn, '目标带有 ⋯ 更多操作按钮')
    assert.equal(moreBtn.props['aria-haspopup'], 'menu')
    assert.equal(moreBtn.props['aria-expanded'], 'false')
    // 接管标记与隐藏原生目标条的规则
    assert.equal(attrs['data-dsh-progress-owns-goal'], '1')
    const css = createdStyles.map((s) => s.textContent).join('\n')
    assert.match(css, /html\[data-dsh-progress-owns-goal="1"\] \[data-goal-bar\]\{display:none !important\}/)
    // 主题贴合：七套非基础主题的目标带都按各自胶囊的内边距与圆角贴边，不能再内缩 7-9px（v0.7.1 风险整改）
    for (const theme of ['aurora', 'matrix', 'chrome', 'eclipse', 'abyss', 'velvet', 'celadon']) {
      const rule = css.match(new RegExp('\\.pd-dock\\[data-pd-theme="' + theme + '"\\] \\.pd-gb\\{--_x:calc\\(var\\(--pd-bar-px\\) \\+ \\d+px\\);--_t:calc\\(var\\(--pd-bar-py\\) \\+ \\d+px\\);border-radius:calc\\([^}]*0 0\\}'))
      assert.ok(rule, theme + ' 主题的目标带必须按其胶囊的内边距与圆角贴合')
    }
    for (const theme of ['matrix', 'eclipse', 'abyss', 'velvet', 'celadon']) {
      assert.match(css, new RegExp('\\.pd-dock\\[data-pd-theme="' + theme + '"\\] \\.pd-gb\\{--_x:calc\\(var\\(--pd-bar-px\\) \\+ \\d+px\\)'), theme + ' 目标带需抵消该主题额外的水平内边距')
    }
    // 菜单位置由组件实测锚定（换行/窄容器下不被目标带遮住）；编辑输入框不吃掉内边距宽度
    assert.match(css, /\.pd-gb-menu\{[^}]*top:var\(--pd-gb-menu-top, 46px\)/)
    assert.match(css, /\.pd-gb-menu\{[^}]*right:var\(--pd-gb-menu-right/)
    assert.match(css, /\.pd-gb-ta\{[^}]*box-sizing:border-box/)
    assert.match(css, /\.pd-gb-num\{[^}]*box-sizing:border-box/)
    // 暂停 → 通过 /control 发送 goal-pause，服务端返回暂停态后主按钮切换为恢复
    await pauseBtn.props.onClick({})
    await flush()
    assert.deepEqual(posts[0], { sessionId: 'sid-goal', action: 'goal-pause' })
    let pausedBand = bandOf()
    assert.match(pausedBand.props.className, /\bis-warn\b/)
    assert.equal(pausedBand.props['data-goal-activation'], 'disarmed')
    assert.match(textOf(pausedBand), /已暂停 · 待恢复/)
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'pause'), null, '暂停后不再显示暂停按钮')
    const resumeBtn = find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'resume')
    assert.ok(resumeBtn, '暂停后应显示恢复目标按钮')
    assert.match(resumeBtn.props.className, /\bis-cont\b/)
    assert.match(textOf(resumeBtn), /恢复目标/)
    // 恢复
    await resumeBtn.props.onClick({})
    await flush()
    assert.deepEqual(posts[1], { sessionId: 'sid-goal', action: 'goal-resume' })
    assert.match(bandOf().props.className, /\bis-active\b/)
    assert.ok(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'pause'), '恢复后暂停按钮回来')
    // ⋯ 菜单：编辑 / 调整轮次 / 清除，Esc 关闭且不发请求
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props.onClick({})
    await flush()
    const menu = find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-menu')
    assert.ok(menu, '点 ⋯ 展开更多目标操作菜单')
    assert.equal(menu.props.role, 'menu')
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props['aria-expanded'], 'true')
    const editItem = find(menu, (n) => n.props && n.props['data-goal-action'] === 'edit')
    assert.ok(editItem)
    assert.match(editItem.props.className, /\bis-focus\b/)
    assert.match(textOf(editItem), /编辑目标…/)
    assert.match(textOf(find(menu, (n) => n.props && n.props['data-goal-action'] === 'edit-rounds')), /调整最大轮次…/)
    const clearItem = find(menu, (n) => n.props && n.props['data-goal-action'] === 'clear')
    assert.ok(clearItem)
    assert.match(clearItem.props.className, /\bis-danger\b/)
    assert.match(textOf(clearItem), /清除目标…/)
    assert.ok(find(menu, (n) => n.props && n.props.className === 'pd-gb-sep'), '清除项与编辑项之间有分隔线')
    menu.props.onKeyDown({ key: 'Escape', preventDefault() {} })
    await flush()
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-menu'), null, 'Esc 关闭菜单')
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props['aria-expanded'], 'false')
    assert.equal(posts.length, 2, '开关菜单不发请求')
    // 清除需要二次确认：第一次点清除只进入确认态、不发请求；第二次才发 goal-clear
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props.onClick({})
    await flush()
    await find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'clear').props.onClick({})
    await flush()
    assert.equal(posts.length, 2, '第一次点击清除不能直接发请求')
    const confirmBtn = find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'clear-confirm')
    assert.ok(confirmBtn, '第一次点击后应变成确认清除按钮')
    assert.match(confirmBtn.props.className, /\bis-danger\b/)
    assert.match(confirmBtn.props.className, /\bis-armed\b/)
    assert.match(textOf(confirmBtn), /确认清除目标/)
    assert.match(textOf(confirmBtn), /3\.5s/)
    assert.doesNotMatch(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit').props.className, /\bis-focus\b/, '确认清除时焦点项不再高亮编辑')
    await confirmBtn.props.onClick({})
    await flush()
    assert.deepEqual(posts[2], { sessionId: 'sid-goal', action: 'goal-clear' })
    assert.equal(goal, null)
    assert.equal(bandOf(), null, '目标清除后目标带消失')
    assert.equal(attrs['data-dsh-progress-owns-goal'], undefined, '没有目标时不能隐藏原生条')
    assert.ok(find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-top'), '进度条本身仍在（本轮活动仍存在）')
  } finally {
    rt.unmount()
  }
  assert.equal(attrs['data-dsh-progress-owns-goal'], undefined, '卸载后接管标记必须清理')

  // 关掉接管偏好：实时活动仍在，进度条照常显示，但目标带让位、不打接管标记
  goal = makeGoal()
  const attrs2 = {}
  const docEl2 = { setAttribute(k, v) { attrs2[k] = v }, removeAttribute(k) { delete attrs2[k] } }
  const storage2 = memoryStorage()
  storage2.data['dsh-session-progress:prefs:v1'] = JSON.stringify({ takeoverGoal: false })
  const off = loadPlugin(fetchImpl, undefined, storage2, docEl2)
  const rtOff = mount(off.kit, off.registrations['conversation.input.dock:session-progress-dock'].comp, { sessionId: 'sid-goal' })
  await flush()
  try {
    assert.ok(rtOff.tree, '实时活动仍在，进度条照常显示')
    assert.equal(find(rtOff.tree, (n) => n.props && typeof n.props.className === 'string' && /^pd-gb(\s|$)/.test(n.props.className)), null, '关闭接管后不渲染目标带')
    assert.equal(attrs2['data-dsh-progress-owns-goal'], undefined, '关闭接管后原生目标条保持可见')
  } finally {
    rtOff.unmount()
  }
})

test('目标带阻塞态与编辑：校验输入、只提交改动字段、Ctrl+Enter 保存与 Esc 取消，失败时显示服务端消息', async () => {
  const attrs = {}
  const docEl = { setAttribute(k, v) { attrs[k] = v }, removeAttribute(k) { delete attrs[k] } }
  const liveActive = { state: 'running', stateLabel: '进行中', percent: 40, turnNo: 5 }
  const SID = 'sid-goal-b'
  let goal = {
    id: 'g-goal-b', revision: 1, objective: '原目标：只读采集终端', phase: 'blocked', activation: 'armed',
    maxGoalRounds: 64, roundsStarted: 40, exhausted: false,
    blockedReason: { code: 'need-approval', message: '等待用户批准' },
    canPause: false, canResume: false, canEdit: true, canClear: true
  }
  const posts = []
  let failNext = false
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: SID, title: '', live: liveActive, goal, control: null }) })
    }
    if (method === 'POST' && url.includes('/plugins/dsh-session-progress/control')) {
      const body = JSON.parse(o.body || '{}')
      posts.push(body)
      if (failNext) {
        failNext = false
        return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ ok: false, code: 'GOAL_INVALID_TRANSITION', message: '目标已经暂停，不能再次暂停' }) })
      }
      if (body.action === 'goal-edit') {
        const maxNext = body.maxGoalRounds !== undefined ? body.maxGoalRounds : goal.maxGoalRounds
        const exhaustedNext = goal.roundsStarted >= maxNext
        goal = {
          ...goal,
          objective: body.objective !== undefined ? body.objective : goal.objective,
          maxGoalRounds: maxNext,
          // 真实 DSH：goals.edit 只改 objective / maxGoalRounds，phase 与 activation 原样保留
          exhausted: exhaustedNext, canResume: !exhaustedNext
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'goal-edit', goal }) })
      }
      if (body.action === 'goal-resume') {
        goal = { ...goal, phase: 'active', activation: 'armed', canPause: true, canResume: false, blockedReason: null }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'goal-resume', goal }) })
      }
      return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ ok: false, code: 'bad-request', message: 'unexpected action' }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, kit } = loadPlugin(fetchImpl, undefined, memoryStorage(), docEl)
  const rt = mount(kit, registrations['conversation.input.dock:session-progress-dock'].comp, { sessionId: SID })
  await flush()
  const bandOf = () => find(rt.tree, (n) => n.props && typeof n.props.className === 'string' && /^pd-gb(\s|$)/.test(n.props.className))
  try {
    // 受阻：显示原因、轮次与填充比例；不可恢复时不提供任何主操作
    let band = bandOf()
    assert.ok(band, '目标带应渲染')
    assert.match(band.props.className, /\bis-err\b/)
    assert.equal(band.props['data-goal-phase'], 'blocked')
    let txt = textOf(rt.tree)
    assert.match(txt, /受阻 · 等待用户批准/)
    assert.match(txt, /40\/64 轮/)
    const railFill = find(band, (n) => n.props && n.props.style && n.props.style.width)
    assert.ok(railFill, '已开始轮次大于 0 时应画填充')
    assert.equal(railFill.props.style.width, '62.5%')
    for (const a of ['pause', 'resume', 'raise']) {
      assert.equal(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === a), null, '受阻且不可恢复时不显示 ' + a + ' 按钮')
    }
    // ⋯ → 编辑目标…
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props.onClick({})
    await flush()
    find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit').props.onClick({})
    await flush()
    assert.equal(find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-menu'), null, '进入编辑态时菜单收起')
    band = bandOf()
    assert.match(band.props.className, /\bis-editing\b/)
    assert.equal(band.props['data-goal-action'], 'edit')
    const ta = find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-ta')
    assert.ok(ta, '编辑态应有目标内容输入框')
    assert.equal(ta.props.value, '原目标：只读采集终端')
    assert.equal(ta.props.rows, 2)
    assert.equal(ta.props['aria-label'], '目标内容')
    const num = find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-num')
    assert.ok(num, '编辑态应有最大轮次输入框')
    assert.equal(num.props.value, '64')
    assert.equal(num.props.type, 'number')
    assert.equal(num.props.min, 1)
    assert.equal(num.props.max, 100000)
    assert.match(textOf(rt.tree), /Ctrl\+Enter 保存 · Esc 取消/)
    // 非法轮次：就地报错，不发请求，保留编辑态
    num.props.onChange({ target: { value: '0' } })
    await flush()
    find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit-save').props.onClick({})
    await flush()
    assert.equal(posts.length, 0, '输入非法时不能发出 goal-edit')
    const err = find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-err')
    assert.ok(err && err.props.role === 'alert', '校验失败应在带内就地显示错误')
    assert.match(textOf(err), /最大轮次必须是正整数/)
    assert.match(bandOf().props.className, /\bis-editing\b/, '校验失败后保留编辑态与输入')
    // 只调高最大轮次：patch 中不带未改动的 objective
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-num').props.onChange({ target: { value: '80' } })
    await flush()
    await find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit-save').props.onClick({})
    await flush()
    assert.deepEqual(posts[0], { sessionId: SID, action: 'goal-edit', maxGoalRounds: 80 })
    band = bandOf()
    assert.doesNotMatch(band.props.className, /\bis-editing\b/, '保存成功后退出编辑态')
    assert.match(band.props.className, /\bis-err\b/, '编辑只改目标字段：真实宿主不会擅自把受阻目标改回活动态')
    assert.equal(band.props['data-goal-phase'], 'blocked')
    assert.equal(band.props['data-goal-activation'], 'armed')
    txt = textOf(rt.tree)
    assert.match(txt, /40\/80 轮/)
    assert.match(txt, /受阻 · 等待用户批准/)
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'pause'), null, '仍受阻时不能直接暂停')
    const resumeAfterEdit = find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'resume')
    assert.ok(resumeAfterEdit, '轮次不再耗尽后恢复按钮可用')
    assert.match(resumeAfterEdit.props.className, /\bis-cont\b/)
    // 单独的 goal-resume 才把目标解回活动态
    await resumeAfterEdit.props.onClick({})
    await flush()
    assert.deepEqual(posts[1], { sessionId: SID, action: 'goal-resume' })
    band = bandOf()
    assert.match(band.props.className, /\bis-active\b/)
    assert.equal(band.props['data-goal-activation'], 'armed')
    assert.ok(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'pause'), '恢复为活动态后暂停按钮出现')
    // 调整最大轮次… → Esc 取消编辑，不发请求
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props.onClick({})
    await flush()
    find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit-rounds').props.onClick({})
    await flush()
    assert.match(bandOf().props.className, /\bis-editing\b/)
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-ta').props.onKeyDown({ key: 'Escape', preventDefault() {} })
    await flush()
    assert.doesNotMatch(bandOf().props.className, /\bis-editing\b/)
    assert.equal(posts.length, 2, 'Esc 取消不发请求')
    // 同时改目标内容与轮次：两个字段都提交，目标内容去首尾空白；Ctrl+Enter 保存
    find(rt.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props.onClick({})
    await flush()
    find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit').props.onClick({})
    await flush()
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-ta').props.onChange({ target: { value: '  新目标：完整回归  ' } })
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-num').props.onChange({ target: { value: '90' } })
    await flush()
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-ta').props.onKeyDown({ key: 'Enter', ctrlKey: true, preventDefault() {} })
    await flush()
    assert.deepEqual(posts[2], { sessionId: SID, action: 'goal-edit', objective: '新目标：完整回归', maxGoalRounds: 90 })
    txt = textOf(rt.tree)
    assert.match(txt, /新目标：完整回归/)
    assert.match(txt, /40\/90 轮/)
    // 服务端拒绝时显示真实 message 而不是吞掉；目标状态不被改动
    failNext = true
    await find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'pause').props.onClick({})
    await flush()
    assert.deepEqual(posts[3], { sessionId: SID, action: 'goal-pause' })
    const err2 = find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-err')
    assert.ok(err2 && err2.props.role === 'alert', '动作失败时应显示错误')
    assert.match(textOf(err2), /目标已经暂停，不能再次暂停/)
    assert.match(bandOf().props.className, /\bis-active\b/, '失败后目标状态不被改动')
  } finally {
    rt.unmount()
  }
})

test('轮次预算用尽时给出调高轮次的入口；本轮尚无活动时仍渲染目标带；关闭接管且无实况时不渲染', async () => {
  const attrs = {}
  const docEl = { setAttribute(k, v) { attrs[k] = v }, removeAttribute(k) { delete attrs[k] } }
  const liveActive = { state: 'running', stateLabel: '进行中', percent: 55, turnNo: 3 }
  const SID = 'sid-goal-c'
  let goal = {
    id: 'g-goal-c', revision: 2, objective: '完成完整回归', phase: 'paused', activation: 'disarmed',
    maxGoalRounds: 2, roundsStarted: 2, exhausted: true, blockedReason: null,
    canPause: false, canResume: false, canEdit: true, canClear: true
  }
  const posts = []
  const fetchImpl = (url, o = {}) => {
    const method = o.method || 'GET'
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: SID, title: '', live: liveActive, goal, control: null }) })
    }
    if (method === 'POST' && url.includes('/plugins/dsh-session-progress/control')) {
      const body = JSON.parse(o.body || '{}')
      posts.push(body)
      if (body.action === 'goal-edit') {
        const maxNext = body.maxGoalRounds !== undefined ? body.maxGoalRounds : goal.maxGoalRounds
        const exhaustedNext = goal.roundsStarted >= maxNext
        goal = {
          ...goal,
          objective: body.objective !== undefined ? body.objective : goal.objective,
          maxGoalRounds: maxNext,
          // 真实 DSH：goals.edit 不改 phase / activation；这里仍保持 paused + disarmed
          exhausted: exhaustedNext, canResume: !exhaustedNext
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'goal-edit', goal }) })
      }
      if (body.action === 'goal-resume') {
        goal = { ...goal, phase: 'active', activation: 'armed', canPause: true, canResume: false }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, action: 'goal-resume', goal }) })
      }
      return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ ok: false, code: 'bad-request', message: 'unexpected action' }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const { registrations, kit } = loadPlugin(fetchImpl, undefined, memoryStorage(), docEl)
  const rt = mount(kit, registrations['conversation.input.dock:session-progress-dock'].comp, { sessionId: SID })
  await flush()
  const bandOf = () => find(rt.tree, (n) => n.props && typeof n.props.className === 'string' && /^pd-gb(\s|$)/.test(n.props.className))
  try {
    // 轮次预算用尽：玫红、满轨、主按钮只有一个「调高轮次」
    let band = bandOf()
    assert.ok(band, '目标带应渲染')
    assert.match(band.props.className, /\bis-err\b/)
    assert.match(textOf(band), /预算用尽/)
    assert.match(textOf(band), /2\/2 轮/)
    const railFill = find(band, (n) => n.props && n.props.style && n.props.style.width)
    assert.ok(railFill)
    assert.equal(railFill.props.style.width, '100%')
    const raiseBtn = find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'raise')
    assert.ok(raiseBtn, '预算用尽时应给出「调高轮次」按钮')
    assert.match(raiseBtn.props.className, /\bis-cont\b/)
    assert.match(textOf(raiseBtn), /调高轮次/)
    assert.equal(raiseBtn.props.title, '调高最大轮次并恢复目标')
    assert.equal(find(rt.tree, (n) => n.props && (n.props['data-goal-action'] === 'pause' || n.props['data-goal-action'] === 'resume')), null, '预算用尽时不提供暂停/恢复')
    // 调高轮次 → 不经过菜单、直接进入编辑态，最大轮次已带出来
    raiseBtn.props.onClick({})
    await flush()
    band = bandOf()
    assert.match(band.props.className, /\bis-editing\b/)
    const num = find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-num')
    assert.equal(num.props.value, '2')
    // 目标内容为空时保存按钮禁用；恢复内容后可保存
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-ta').props.onChange({ target: { value: '   ' } })
    await flush()
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit-save').props.disabled, true, '目标内容为空时不能保存')
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-ta').props.onChange({ target: { value: '完成完整回归' } })
    await flush()
    find(rt.tree, (n) => n.props && n.props.className === 'pd-gb-num').props.onChange({ target: { value: '6' } })
    await flush()
    await find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'edit-save').props.onClick({})
    await flush()
    assert.deepEqual(posts[0], { sessionId: SID, action: 'goal-edit', maxGoalRounds: 6 })
    assert.deepEqual(posts[1], { sessionId: SID, action: 'goal-resume' }, '「调高轮次」保存后自动链一次 goal-resume（宿主 goals.edit 不会自动恢复目标）')
    band = bandOf()
    assert.match(band.props.className, /\bis-active\b/)
    assert.equal(band.props['data-goal-phase'], 'active')
    assert.equal(band.props['data-goal-activation'], 'armed')
    assert.match(textOf(rt.tree), /2\/6 轮/)
    assert.doesNotMatch(textOf(rt.tree), /预算用尽/)
    assert.ok(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'pause'), '调高并恢复后暂停按钮出现')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-goal-action'] === 'resume'), null)
  } finally {
    rt.unmount()
  }

  // 本轮尚无活动：live:null 但目标仍在，仍渲染目标带 + 安静说明行（忽略 collapsed 偏好），原生条不闪现
  const goalQ = {
    id: 'g-goal-q', revision: 1, objective: '空闲时目标也看得见', phase: 'active', activation: 'armed',
    maxGoalRounds: 256, roundsStarted: 0, exhausted: false, blockedReason: null,
    canPause: true, canResume: false, canEdit: true, canClear: true
  }
  const attrsQ = {}
  const docElQ = { setAttribute(k, v) { attrsQ[k] = v }, removeAttribute(k) { delete attrsQ[k] } }
  const storageQ = memoryStorage()
  storageQ.data['dsh-session-progress:prefs:v1'] = JSON.stringify({ collapsed: true })
  const fetchQ = (url, o = {}) => {
    const method = o.method || 'GET'
    if (method === 'GET' && url.includes('/plugins/dsh-session-progress/live')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, sessionId: 'sid-goal-q', title: '', live: null, goal: goalQ, control: null }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false }) })
  }
  const q = loadPlugin(fetchQ, undefined, storageQ, docElQ)
  const rtQ = mount(q.kit, q.registrations['conversation.input.dock:session-progress-dock'].comp, { sessionId: 'sid-goal-q' })
  await flush()
  try {
    assert.ok(rtQ.tree, '目标仍在时，即使本轮没有活动也要显示卡片')
    assert.match(rtQ.tree.props.className, /\bpd-dock\b/)
    assert.equal(rtQ.tree.props['data-collapsed'], 'false', 'quiet 卡片没有可收起的顶栏，始终展开')
    assert.equal(rtQ.tree.props['data-state'], '')
    const bandQ = find(rtQ.tree, (n) => n.props && typeof n.props.className === 'string' && /^pd-gb(\s|$)/.test(n.props.className))
    assert.ok(bandQ, '本轮尚无活动时仍渲染目标带')
    assert.match(bandQ.props.className, /\bis-muted\b/)
    assert.equal(bandQ.props['data-goal-phase'], 'active')
    assert.match(textOf(bandQ), /本轮尚无活动/)
    assert.match(textOf(rtQ.tree), /0\/256 轮/)
    assert.match(textOf(rtQ.tree), /本轮尚无活动 —— 目标仍在进行，下一轮开始后这里会接上实况。/)
    assert.equal(find(rtQ.tree, (n) => n.props && n.props.className === 'pd-dock-top'), null, '没有实时活动时不画空顶栏')
    assert.equal(find(rtQ.tree, (n) => n.props && n.props.role === 'progressbar'), null, '没有实时活动时不画空进度轨')
    assert.equal(find(rtQ.tree, (n) => n.props && (n.props['data-goal-action'] === 'pause' || n.props['data-goal-action'] === 'resume' || n.props['data-goal-action'] === 'raise')), null, '空闲时不显示主操作')
    assert.equal(attrsQ['data-dsh-progress-owns-goal'], '1', '本轮尚无活动也由目标带接管，避免原生条闪现')
    find(rtQ.tree, (n) => n.props && n.props.className === 'pd-dock-gear pd-gb-more').props.onClick({})
    await flush()
    assert.ok(find(rtQ.tree, (n) => n.props && n.props['data-goal-action'] === 'edit'), '空闲时仍可编辑目标')
  } finally {
    rtQ.unmount()
  }

  // 关闭接管且没有实时活动：什么都不渲染，原生目标条接管
  const attrsOff = {}
  const docElOff = { setAttribute(k, v) { attrsOff[k] = v }, removeAttribute(k) { delete attrsOff[k] } }
  const storageOff = memoryStorage()
  storageOff.data['dsh-session-progress:prefs:v1'] = JSON.stringify({ takeoverGoal: false })
  const off = loadPlugin(fetchQ, undefined, storageOff, docElOff)
  const rtOff = mount(off.kit, off.registrations['conversation.input.dock:session-progress-dock'].comp, { sessionId: 'sid-goal-q' })
  await flush()
  try {
    assert.equal(rtOff.tree, null, '不接管且无实况时插件不渲染任何东西')
    assert.equal(attrsOff['data-dsh-progress-owns-goal'], undefined)
  } finally {
    rtOff.unmount()
  }
})

test('健康雷达无异常信号时顶栏不占「状态良好」徽标；有信号才显示徽标与提醒', async () => {
  const base = {
    state: 'running', stateLabel: '进行中', percent: 40, phase: 'coding', phaseLabel: '编码实现中', turnNo: 1,
    health: { score: 100, level: 'good', signals: [] }
  }
  const good = makeServer({ live: base })
  const first = loadPlugin(good.fetchImpl)
  const rt = mount(first.kit, first.registrations['conversation.input.dock'].comp, { sessionId: 'sid-health-good' })
  await flush()
  try {
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-health']), null, '无信号时不渲染健康徽标')
    assert.equal(find(rt.tree, (n) => n.props && String(n.props.className || '').includes('pd-dock-health')), null)
    assert.doesNotMatch(textOf(rt.tree), /状态良好/, '没问题就不报「状态良好」，不占顶栏位置')
    assert.equal(find(rt.tree, (n) => n.props && n.props['data-signal']), null)
  } finally {
    rt.unmount()
  }
  const bad = makeServer({
    live: Object.assign({}, base, {
      health: { score: 60, level: 'notice', signals: [{ key: 'stall', tone: 'warn', label: '可能停滞', detail: '步骤数 20 轮未增长' }] }
    })
  })
  const second = loadPlugin(bad.fetchImpl)
  const rt2 = mount(second.kit, second.registrations['conversation.input.dock'].comp, { sessionId: 'sid-health-bad' })
  await flush()
  try {
    const chip = find(rt2.tree, (n) => n.props && n.props['data-health'])
    assert.ok(chip, '有信号时应渲染健康徽标')
    assert.equal(chip.props['data-health'], 'notice')
    assert.match(textOf(chip), /可能停滞/)
    assert.match(chip.props.title, /步骤数 20 轮未增长/)
    const sig = find(rt2.tree, (n) => n.props && n.props['data-signal'] === 'stall')
    assert.ok(sig, '正文提醒条同步显示该信号')
  } finally {
    rt2.unmount()
  }
})
