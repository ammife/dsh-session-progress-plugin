/**
 * DSH 会话进度插件（dsh-session-progress-plugin）· Host 入口。
 *
 * 完全独立的插件：只做「真实会话实况」一件事，不与任何其他插件耦合——
 *  1. 从真实会话事件流（活会话内存快照 / 磁盘 session.v4.jsonl.zstd）提炼本轮实况；
 *  2. 提供 Host 服务 sessionProgress（live / liveWithAgents / readEvents / warm / turnSummary / refreshChildIndex）；
 *  3. 注册 HTTP 桥（/plugins/dsh-session-progress/*）：/live、/stream（本轮实况）、/turn（第 N 轮结束摘要）、
 *     /control（暂停 / 终止 / 继续：走宿主公开服务，见 control.js）。
 *
 * 实况数据只来自 DSH 自己的会话事件；不写会话事件、不建立任务、不读取也不调用任何其他插件。
 */
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { assessSummaryComplexity, etaTextOf, summarizeActivity, eventsUpToTurn, withTiming } from './shared/activity.js';
import { asRestartInterrupted } from './shared/diagnosis.js';
import { createControl } from './control.js';

export const name = 'dsh-session-progress';
export const inject = [];

const BASE = '/plugins/dsh-session-progress';
const STREAM_TICK_MS = 1000;

/** 流式推送的内容指纹：忽略随时间自然漂移的 ETA 秒数，只保留真实变化，避免每秒无意义重发。 */
function streamFingerprint(payload) {
  const live = payload && payload.live ? payload.live : null;
  const goal = payload && payload.goal ? payload.goal : null;
  return JSON.stringify({
    t: payload ? payload.title : '',
    g: goal ? [goal.id, goal.revision, goal.phase, goal.activation, goal.objective, goal.maxGoalRounds, goal.roundsStarted, goal.exhausted, goal.blockedReason ? goal.blockedReason.code : ''] : null,
    l: live ? [
      live.state, live.percent, live.phase, live.turnNo, live.toolCalls, live.steps, live.lastActivityAt,
      live.endKind, live.endError, live.health ? live.health.level : '',
      live.diagnosis ? [live.diagnosis.kind, live.diagnosis.code, live.diagnosis.retryable] : null,
      live.stateLabel || '',
      payload && payload.control ? [payload.control.canPause, payload.control.canTerminate, payload.control.canContinue, payload.control.pendingHuman, payload.control.busy] : null,
      live.telemetry && live.telemetry.tools ? [live.telemetry.tools.calls, live.telemetry.tools.errors] : null,
      live.telemetry && live.telemetry.tokens ? [live.telemetry.tokens.output, live.telemetry.tokens.input, live.telemetry.tokens.cacheRead] : null,
      live.line ? [live.line.kind, (live.line.nodes || []).map((n) => n.key + ':' + n.state).join(',')] : null,
      Array.isArray(live.agents) ? live.agents.map((a) => [a.id, a.state, a.percent]) : null,
    ] : null,
  });
}

function getService(ctx, key) {
  try { return ctx.get ? ctx.get(key) : undefined; } catch { return undefined; }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
  }
  res.end(body);
}

function queryParam(req, key) {
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    return u.searchParams.get(key) || '';
  } catch { return ''; }
}

function isOwnerPeer(peer) {
  if (!peer || typeof peer !== 'object') return true;
  const principal = peer.principal;
  if (!principal || typeof principal !== 'object') return true;
  if (principal.kind == null) return true;
  return principal.kind === 'owner';
}

/** 读取 JSON 请求体（≤ limit 字节）；支持已解析的 req.body、字符串、异步迭代器与事件流四种形态。 */
async function readJsonBody(req, limit) {
  try {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > limit) return { tooLarge: true };
      try { return { value: JSON.parse(req.body) }; } catch { return { badJson: true }; }
    }
    if (req.body && typeof req.body === 'object') {
      try { if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > limit) return { tooLarge: true }; } catch { /* ignore */ }
      return { value: req.body };
    }
    let text = '';
    if (req && typeof req[Symbol.asyncIterator] === 'function') {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buf.length;
        if (size > limit) return { tooLarge: true };
        chunks.push(buf);
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else if (req && typeof req.on === 'function') {
      const raw = await new Promise((resolve) => {
        let size = 0;
        const chunks = [];
        let done = false;
        const finish = (v) => { if (done) return; done = true; resolve(v); };
        req.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          size += buf.length;
          if (size > limit) { finish({ tooLarge: true }); return; }
          chunks.push(buf);
        });
        req.on('end', () => finish({ text: Buffer.concat(chunks).toString('utf8') }));
        req.on('error', () => finish({ text: '' }));
      });
      if (raw.tooLarge) return { tooLarge: true };
      text = raw.text;
    }
    if (!text.trim()) return { badJson: true };
    try { return { value: JSON.parse(text) }; } catch { return { badJson: true }; }
  } catch {
    return { badJson: true };
  }
}

export function createHub(ctx) {
  // 真实会话实况：活会话直接读内存里的事件快照（宿主 sessions.get(id).snapshotEvents()）；
  // 历史会话读磁盘上的 session.v4.jsonl.zstd，按 (mtime,size) 缓存解析结果，文件变了才重算。
  const activityCache = new Map();
  const eventCache = new Map();
  const sessionFileCache = new Map();
  const warming = new Set();
  // 有界缓存：长跑或多会话场景下，解压后的事件数组不能无限堆积在内存里。
  // 命中时把条目移到末尾（Map 保持插入顺序），超出上限时从最旧条目开始淘汰。
  const MAX_EVENT_SESSIONS = 24;
  const MAX_ACTIVITY_SESSIONS = 64;
  const MAX_SESSION_FILE_ENTRIES = 500;
  function cacheSet(map, key, value, max) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return value;
  }

  function sessionsRoot() {
    return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');
  }

  function findSessionFile(sid) {
    if (typeof sid !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(sid)) return '';
    const cached = sessionFileCache.get(sid);
    if (cached && existsSync(cached)) {
      cacheSet(sessionFileCache, sid, cached, MAX_SESSION_FILE_ENTRIES);
      return cached;
    }
    const root = sessionsRoot();
    let dirs = [];
    try {
      dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch { return ''; }
    for (const dir of dirs) {
      const p = join(root, dir, sid, 'session.v4.jsonl.zstd');
      if (existsSync(p)) { cacheSet(sessionFileCache, sid, p, MAX_SESSION_FILE_ENTRIES); return p; }
    }
    return '';
  }

  function readPersistedEvents(sid) {
    const file = findSessionFile(sid);
    if (!file) return null;
    let st;
    try { st = statSync(file); } catch { return null; }
    const cached = eventCache.get(sid);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      cacheSet(eventCache, sid, cached, MAX_EVENT_SESSIONS);
      return cached.events;
    }
    let text;
    try { text = zlib.zstdDecompressSync(readFileSync(file)).toString('utf8'); } catch { return null; }
    const events = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev && typeof ev === 'object') events.push(ev);
      } catch { /* 忽略损坏行，真实日志尾部可能不完整 */ }
    }
    cacheSet(eventCache, sid, { mtimeMs: st.mtimeMs, size: st.size, events }, MAX_EVENT_SESSIONS);
    return events;
  }

  function readPersistedActivity(sid) {
    const events = readPersistedEvents(sid);
    if (!events) return null;
    const cached = activityCache.get(sid);
    if (cached && cached.events === events) {
      cacheSet(activityCache, sid, cached, MAX_ACTIVITY_SESSIONS);
      return cached.activity;
    }
    const activity = summarizeActivity(events);
    cacheSet(activityCache, sid, { events, activity }, MAX_ACTIVITY_SESSIONS);
    return activity;
  }

  /** 读取某个真实会话的原始事件流（活会话内存快照优先，其次磁盘日志）；找不到返回 null。 */
  function readEvents(sid) {
    if (typeof sid !== 'string' || !sid) return null;
    const live = getService(ctx, 'sessions');
    if (live && typeof live.get === 'function') {
      try {
        const s = live.get(sid);
        if (s && typeof s.snapshotEvents === 'function') {
          const events = s.snapshotEvents();
          if (Array.isArray(events) && events.length) return events;
        }
      } catch { /* 落到磁盘读取 */ }
    }
    return readPersistedEvents(sid);
  }

  /** 读取某个真实会话的实况摘要；找不到会话或解析失败返回 null（界面退回正式进度，不报错）。 */
  function readActivity(sid) {
    if (typeof sid !== 'string' || !sid) return null;
    try {
      const events = readEvents(sid);
      if (!events || !events.length) return null;
      // 活会话快照每次轮询都是新的事件数组：按会话缓存上一次的轮次/事件条数，未变化直接复用，
      // 避免对动辄数万条事件的大会话每 2 秒重复跑一遍 summarizeActivity。
      const live = getService(ctx, 'sessions');
      const liveSession = live && typeof live.get === 'function' ? live.get(sid) : null;
      if (liveSession) {
        const last = activityCache.get(sid);
        const lastEv = last && Array.isArray(last.events) ? last.events : null;
        const sameTail = lastEv && lastEv.length && events.length
          ? (lastEv.length === events.length && lastEv[lastEv.length - 1] === events[events.length - 1])
          : false;
        if (last && last.live && sameTail && last.activity) return last.activity;
        let activity = summarizeActivity(events);
        if (activity.state === 'running' && hasControlPlane()) {
          const agents = getService(ctx, 'agents');
          let agent = null;
          try { agent = agents && typeof agents.get === 'function' ? agents.get(sid) : null; } catch { agent = null; }
          if (!agent || agent.status !== 'running') activity = asRestartInterrupted(activity);
        }
        activity = withTiming(activity, Date.now());
        cacheSet(activityCache, sid, { live: true, events, activity }, MAX_ACTIVITY_SESSIONS);
        return activity;
      }
      const persisted = readPersistedActivity(sid);
      if (!persisted) return null;
      // 持久化日志里还停在 running（turn/start 后没有 turn/end），而宿主已经不在跑它：
      // 按「宿主/客户端重启中断」呈现，界面才能给出「继续」按钮。仅在真实宿主（带 agents/sessionController 服务）时改写，
      // 纯静态解析（单测 / 离线查看）仍保持原始事件口径。
      const view = hasControlPlane() ? asRestartInterrupted(persisted) : persisted;
      return withTiming(view, Date.now());
    } catch { return null; }
  }

  function hasControlPlane() {
    return !!(getService(ctx, 'agents') || getService(ctx, 'sessionController') || getService(ctx, 'sessionAutoResume'));
  }

  /** 后台分批预热历史会话实况缓存，避免第一次打开项目时同步解压阻塞事件循环。 */
  function warm(sids) {
    const queue = (Array.isArray(sids) ? sids : []).filter((sid) => typeof sid === 'string' && sid && !warming.has(sid));
    if (!queue.length) return;
    for (const sid of queue) warming.add(sid);
    let i = 0;
    const step = () => {
      const t0 = Date.now();
      while (i < queue.length && Date.now() - t0 < 20) {
        const sid = queue[i++];
        try { readPersistedActivity(sid); } catch { /* ignore */ }
        warming.delete(sid);
      }
      if (i < queue.length) {
        const timer = setTimeout(step, 15);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
    };
    const timer = setTimeout(step, 30);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  // -------------------------------------------------------------------------
  // 子智能体合并：子会话日志第一行 session 事件带 parentSession / origin:'subagent' /
  // createdAt，第二行通常是 subagent/descriptor.label（角色名）。扫描一次建索引后按目录增量更新。
  // /live 会把本轮（从本轮开始到本轮结束/现在）创建的子智能体汇总进 agents，
  // 并把仍在运行的子智能体的预计剩余时间合并进父会话的 ETA。
  // -------------------------------------------------------------------------
  const childLinks = new Map();
  const scannedSessionDirs = new Set();
  let childScanAt = 0;
  let childScanPromise = null;
  const CHILD_SCAN_TTL_MS = 8000;

  function parseSessionHead(text, complete) {
    const lines = String(text || '').split('\n');
    const usable = complete ? lines : lines.slice(0, -1);
    if (!usable.length) return null;
    let session = null;
    try {
      const first = JSON.parse(usable[0]);
      if (first && first.type === 'session') session = first;
    } catch { return null; }
    if (!session) return null;
    let label = '';
    for (let i = 1; i < usable.length && i < 12; i++) {
      try {
        const ev = JSON.parse(usable[i]);
        if (ev && ev.type === 'subagent/descriptor' && ev.data && typeof ev.data.label === 'string') { label = ev.data.label; break; }
        if (ev && ev.type === 'user/message') break;
      } catch { break; }
    }
    // 还没拿到角色名、又只解出了第一行：等下一块数据，避免漏掉 descriptor.label。
    if (!complete && !label && usable.length < 4) return null;
    return { parentSession: typeof session.parentSession === 'string' ? session.parentSession : '', origin: session.origin || '', createdAt: Number(session.createdAt) || 0, label };
  }

  /** 只解压会话日志开头（前几十 KB 内就包含 session 与 descriptor 两行），大日志不必整份解压。 */
  function readSessionHead(file) {
    const MAX_HEAD = 48 * 1024;
    if (typeof zlib.createZstdDecompress === 'function') {
      return new Promise((resolve) => {
        let settled = false;
        let buf = '';
        let stream = null;
        let dec = null;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          try { stream && stream.destroy(); } catch { /* ignore */ }
          try { dec && dec.destroy(); } catch { /* ignore */ }
          resolve(val);
        };
        try {
          stream = createReadStream(file, { highWaterMark: 4096 });
          dec = zlib.createZstdDecompress();
        } catch { resolve(null); return; }
        stream.on('error', () => finish(null));
        dec.on('error', () => finish(null));
        dec.on('data', (chunk) => {
          if (settled) return;
          buf += chunk.toString('utf8');
          const parsed = parseSessionHead(buf, false);
          if (parsed) finish(parsed);
          else if (buf.length > MAX_HEAD) finish(parseSessionHead(buf, true));
        });
        dec.on('end', () => finish(parseSessionHead(buf, true)));
        try { stream.pipe(dec); } catch { finish(null); }
      });
    }
    try { return Promise.resolve(parseSessionHead(zlib.zstdDecompressSync(readFileSync(file)).toString('utf8'), true)); } catch { return Promise.resolve(null); }
  }

  async function refreshChildIndex(options = {}) {
    const force = !!(options && options.force);
    const now = Date.now();
    if (!force && now - childScanAt < CHILD_SCAN_TTL_MS) return;
    if (childScanPromise) { await childScanPromise; if (!force) return; }
    childScanPromise = (async () => {
      let workspaceDirs = [];
      try { workspaceDirs = readdirSync(sessionsRoot(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { childScanAt = Date.now(); return; }
      const pending = [];
      for (const ws of workspaceDirs) {
        let sids = [];
        try { sids = readdirSync(join(sessionsRoot(), ws), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
        for (const sid of sids) {
          if (typeof sid !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(sid)) continue;
          const key = ws + '/' + sid;
          if (scannedSessionDirs.has(key)) continue;
          const file = join(sessionsRoot(), ws, sid, 'session.v4.jsonl.zstd');
          if (!existsSync(file)) continue;
          scannedSessionDirs.add(key);
          pending.push({ key, sid, file });
        }
      }
      // 每次最多并发解压 8 个日志头，避免打开页面时卡住事件循环。
      for (let i = 0; i < pending.length; i += 8) {
        await Promise.all(pending.slice(i, i + 8).map(async (item) => {
          const head = await readSessionHead(item.file);
          if (!head) { scannedSessionDirs.delete(item.key); return; }
          if (!head.parentSession || head.origin !== 'subagent') return;
          const list = childLinks.get(head.parentSession) || [];
          if (!list.some((x) => x.sid === item.sid)) list.push({ sid: item.sid, createdAt: head.createdAt || 0, label: head.label || '' });
          childLinks.set(head.parentSession, list);
        }));
      }
      childScanAt = Date.now();
    })();
    try { await childScanPromise; } finally { childScanPromise = null; }
  }

  /** 取当前轮（本轮开始 → 本轮结束/现在）创建的子智能体实况；历史轮次的子智能体不混进当前画面。 */
  function agentsFor(sid, base) {
    const links = (childLinks.get(sid) || []).slice().sort((a, b) => a.createdAt - b.createdAt);
    if (!links.length) return [];
    const startMs = base.turnStartedAt ? Date.parse(base.turnStartedAt) : NaN;
    const endMs = base.turnEndedAt ? Date.parse(base.turnEndedAt) : Date.now();
    const out = [];
    for (const link of links) {
      if (Number.isFinite(startMs) && link.createdAt && link.createdAt < startMs - 1500) continue;
      if (Number.isFinite(endMs) && link.createdAt && link.createdAt > endMs + 5000) continue;
      let act = null;
      try { act = readActivity(link.sid); } catch { act = null; }
      if (!act) {
        out.push({ id: link.sid, label: link.label || '子智能体', state: 'running', stateLabel: '进行中', phaseLabel: '', percent: 0, etaMs: null, etaText: '', active: true });
        continue;
      }
      out.push({
        id: link.sid,
        label: link.label || '子智能体',
        state: act.state,
        stateLabel: act.stateLabel || act.state,
        phaseLabel: act.phaseLabel || '',
        percent: typeof act.percent === 'number' ? act.percent : 0,
        etaMs: typeof act.etaMs === 'number' ? act.etaMs : null,
        etaText: act.etaText || '',
        etaAt: act.etaAt || null,
        etaOverdue: !!act.etaOverdue,
        telemetry: act.telemetry ? {
          tokensOut: act.telemetry.tokens ? Number(act.telemetry.tokens.output) || 0 : 0,
          tools: act.telemetry.tools ? Number(act.telemetry.tools.calls) || 0 : 0,
          errors: act.telemetry.tools ? Number(act.telemetry.tools.errors) || 0 : 0,
        } : null,
        health: act.health ? { level: act.health.level, score: act.health.score, signals: Array.isArray(act.health.signals) ? act.health.signals.map((x) => ({ key: x.key, tone: x.tone, label: x.label, detail: x.detail })) : [] } : null,
        active: act.state === 'running',
        turnNo: act.turnNo || 0,
      });
    }
    return out;
  }

  function mergeAgents(base, sid, now = Date.now()) {
    if (!base) return base;
    const agents = agentsFor(sid, base);
    const activeAgents = agents.filter((a) => a.active);
    const complexity = assessSummaryComplexity(base, { subagentCount: agents.length });
    let out = withTiming({ ...base, complexity, agents, agentTotal: agents.length, agentActive: activeAgents.length }, now);
    if (out.state === 'running' && activeAgents.length) {
      const childRemain = activeAgents.reduce((sum, a) => sum + (typeof a.etaMs === 'number' && a.etaMs > 0 ? a.etaMs : 0), 0);
      if (childRemain > 0) {
        const baseEta = typeof out.etaMs === 'number' && out.etaMs > 0 ? out.etaMs : 0;
        const etaMs = Math.max(5000, Math.round((baseEta + childRemain) / 5000) * 5000);
        out = {
          ...out,
          etaMs,
          etaAt: new Date(now + etaMs).toISOString(),
          etaOverdue: false,
          etaText: etaTextOf(etaMs, false),
          etaBasisLabel: (out.etaBasisLabel ? out.etaBasisLabel + ' + ' : '') + activeAgents.length + ' 个运行中的子智能体剩余用时',
        };
      }
    }
    return out;
  }

  async function liveWithAgents(sid, now = Date.now()) {
    const base = readActivity(sid);
    if (!base) return null;
    try { await refreshChildIndex(); } catch { /* 扫描失败不影响父会话实况 */ }
    try { return mergeAgents(base, sid, now); } catch { return base; }
  }

  /** 第 turn 轮结束时的实况摘要（含历史与活会话；只截取到该轮结束，不受后续轮次影响）。 */
  async function turnSummary(rawSid, turn) {
    let events = null;
    try { events = readEvents(rawSid); } catch { events = null; }
    if (!Array.isArray(events) || !events.length) return { ok: true, sessionId: rawSid, turn, found: false, summary: null };
    const slice = eventsUpToTurn(events, turn);
    const summary = summarizeActivity(slice);
    const found = summary.turnNo === turn || slice.some((e) => e && e.type === 'turn/start' && Number(e.data && e.data.turn) === turn);
    if (!found) return { ok: true, sessionId: rawSid, turn, found: false, summary: null };
    return { ok: true, sessionId: rawSid, turn, found: true, summary };
  }

  const api = {
    /** 真实会话本轮实况；找不到返回 null。 */
    live: readActivity,
    /** 合并本轮子智能体后的实况（/live 用；含 agents 与合并 ETA）。 */
    liveWithAgents,
    refreshChildIndex,
    readEvents,
    warm,
    turnSummary,
  };

  return { api, readActivity, liveWithAgents, refreshChildIndex, warm, turnSummary };
}

export function registerRoutes(ctx, hub) {
  try {
    ctx.effect(() => {
      const disposers = [];
      const control = createControl(ctx, hub);
      disposers.push(() => control.dispose());
      const route = (path, handler) => {
        disposers.push(ctx.webServer.register({
          kind: 'exact',
          path: BASE + path,
          handler: async (req, res, peer) => {
            try {
              await handler(req, res, peer);
            } catch (error) {
              ctx.logger?.warn?.(`[dsh-session-progress] 路由 ${path} 出错：${error.message}`);
              sendJson(res, 500, { ok: false, message: '服务内部错误：' + error.message });
            }
          },
        }));
      };

      // 会话实况：只读单个真实会话的本轮实况事件流。
      route('/live', async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, message: '仅支持 GET' });
        const sid = queryParam(req, 'sessionId');
        if (!sid) return sendJson(res, 400, { ok: false, message: '缺少 sessionId' });
        const live = await hub.liveWithAgents(sid);
        const title = (live && live.title) || '';
        const goal = control.goalOfSession(sid);
        sendJson(res, 200, { ok: true, sessionId: sid, title, live: live || null, goal: goal || null, control: control.describe(sid, live) });
      });

      // 第 N 轮结束提示条：返回第 turn 轮自己的实况摘要（与该轮结束时的口径一致，不受后续轮次影响）。
      route('/turn', async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, message: '仅支持 GET' });
        const sid = queryParam(req, 'sessionId');
        if (!sid) return sendJson(res, 400, { ok: false, message: '缺少 sessionId' });
        const turn = Number(queryParam(req, 'turn'));
        if (!Number.isInteger(turn) || turn <= 0) return sendJson(res, 400, { ok: false, message: 'turn 必须是正整数' });
        const result = await hub.turnSummary(sid, turn);
        // 只按「这一轮自己的状态」给出继续能力；会话此刻是否在跑由客户端用实时快照判断。
        // 把拉取瞬间的 currentState 烘进响应会留下陈旧值：拉取时还在跑 → canContinue=false，
        // 之后实时快照变成 failed/ended 也不会重算，导致失败轮次的「继续」按钮永远不出现。
        result.control = control.describe(sid, result && result.summary ? result.summary : null);
        sendJson(res, 200, result);
      });

      // 会话控制：暂停 / 终止 / 继续。POST JSON { sessionId, action }；只允许本机会话所有者调用。
      route('/control', async (req, res, peer) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: '仅支持 POST' });
        if (!isOwnerPeer(peer)) return sendJson(res, 403, { ok: false, code: 'forbidden', message: '只有本机会话所有者可以控制会话' });
        const raw = await readJsonBody(req, 65536);
        if (raw.tooLarge) return sendJson(res, 413, { ok: false, code: 'body-too-large', message: '请求体过大（上限 65536 字节）' });
        if (raw.badJson) return sendJson(res, 400, { ok: false, code: 'bad-json', message: '请求体不是合法 JSON' });
        const body = raw.value && typeof raw.value === 'object' ? raw.value : {};
        const result = await control.handle(
          typeof body.sessionId === 'string' ? body.sessionId : '',
          typeof body.action === 'string' ? body.action : '',
          body,
        );
        const status = Number.isInteger(result.status) ? result.status : (result.ok ? 200 : 500);
        const payload = { ...result };
        delete payload.status;
        sendJson(res, status, payload);
      });

      // 实时推送（Server-Sent Events）：连接建立后服务端每秒检查一次实况，
      // 内容有变化立即推；没变化时每 10 秒重发一次最新快照保持心跳与相对时间刷新。
      // 客户端 EventSource 不可用或连接失败时自动回落到 /live 轮询。
      route('/stream', async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, message: '仅支持 GET' });
        const sid = queryParam(req, 'sessionId');
        if (!sid) return sendJson(res, 400, { ok: false, message: '缺少 sessionId' });
        if (typeof res.writeHead !== 'function' || typeof res.write !== 'function') {
          return sendJson(res, 501, { ok: false, message: '当前环境不支持流式响应' });
        }
        try {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'connection': 'keep-alive',
            'x-accel-buffering': 'no',
            'x-content-type-options': 'nosniff',
          });
        } catch { return; }
        let closed = false;
        let timer = null;
        let busy = false;
        let lastKey = '';
        let lastSentAt = 0;
        const stop = () => {
          if (closed) return;
          closed = true;
          if (timer) { clearInterval(timer); timer = null; }
          try { if (typeof res.end === 'function') res.end(); } catch { /* ignore */ }
        };
        const push = (event, payload) => {
          if (closed) return;
          try {
            res.write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n');
          } catch { stop(); }
        };
        const send = (force) => {
          if (closed || busy) return;
          busy = true;
          Promise.resolve(hub.liveWithAgents(sid)).then(async (live) => {
            if (closed) return;
            const title = (live && live.title) || '';
            const goal = control.goalOfSession(sid);
            const payload = { ok: true, sessionId: sid, title, live: live || null, goal: goal || null, control: control.describe(sid, live) };
            const fp = streamFingerprint(payload);
            const now = Date.now();
            if (force || fp !== lastKey || now - lastSentAt >= 10000) {
              lastKey = fp;
              lastSentAt = now;
              push('live', payload);
            }
          }).catch(() => { /* 单次读取失败等下一次心跳 */ }).then(() => { busy = false; });
        };
        if (typeof res.on === 'function') {
          res.on('close', stop);
          res.on('error', stop);
        }
        if (req && typeof req.on === 'function') req.on('aborted', stop);
        try {
          res.write('retry: 3000\n\n');
        } catch { stop(); return; }
        push('hello', { ok: true, sessionId: sid, intervalMs: STREAM_TICK_MS });
        send(true);
        timer = setInterval(() => send(false), STREAM_TICK_MS);
        ctx.logger?.debug?.('[dsh-session-progress] /stream 已连接：' + sid);
      });

      return () => {
        for (const dispose of disposers) {
          try { dispose(); } catch { /* ignore */ }
        }
      };
    }, 'session-progress: http bridge');
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-session-progress] HTTP 桥注册失败：${error.message}`);
  }
}

export function apply(ctx) {
  const hub = createHub(ctx);
  try {
    ctx.provide('sessionProgress', hub.api);
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-session-progress] 服务注册失败：${error.message}`);
  }
  ctx.inject(['webServer'], (sctx) => registerRoutes(sctx, hub));
}

export default { name, inject, apply };
