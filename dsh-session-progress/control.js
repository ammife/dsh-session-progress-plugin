/**
 * 会话实况 · 会话控制（暂停 / 终止 / 继续）。
 *
 * 全部走 DSH 公开的宿主服务，不碰会话事件、不改宿主源码：
 *  - 暂停：先暂停 active 目标（阻止目标驱动自动开下一轮）→ 中断运行中的子智能体 → 清掉非人工唤醒消息 →
 *    agent.cancel({kind:'user'}, {keepInbox:true})（保留人工队列）→ 等空闲并复查。
 *  - 终止：同上，但 agent.cancel({kind:'hook', reason:'dsh-session-progress:terminate'}, {keepInbox:false})
 *    并清空队列；turn/end 会记 aborted{reason:{kind:'hook',reason}}，事件可推导为「已终止」。
 *  - 继续：原生自动续跑候选（sessionAutoResume.decide）→ 已在运行 → 队列已有待发消息 → 暂停中的目标 resume →
 *    原生空内容重试（sessionController.prompt，content:[]）→ 回落为一条「接着做」的普通 follow-up。
 * 每个会话同一时刻只允许一个控制操作（同 action 复用同一 Promise，异 action 返回 409 pending）。
 */
import { createHash } from 'node:crypto';

export const TERMINATE_MARKER = 'dsh-session-progress:terminate';
export const CONTINUE_TEXT = '（会话进度插件）请继续完成上一轮被中断或失败的任务：先查看当前会话里已有的进度与待办，从断点接着做，不要重复已经完成的工作；不要重新询问已经确认过的需求。';

export const QUIESCE_TIMEOUT_MS = 8000;
export const MAX_ROUNDS = 6;
export const SETTLE_GRACE_MS = 300;
export const PROMPT_TIMEOUT_MS = 10000;
const IDLE_WAIT_MS = 2500;
const CONTINUE_DEDUPE_MS = 2000;
const AUTO_RESUME_WAIT_MS = 300;

function svc(ctx, key) {
  try { return typeof ctx.get === 'function' ? ctx.get(key) : undefined; } catch { return undefined; }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function clipText(value, max) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function isHumanSource(source) {
  const kind = source && source.kind;
  return kind === 'user' || kind === 'retry';
}

function pendingAll(agent) {
  const inbox = agent && agent.inbox;
  if (!inbox) return 0;
  let n = 0;
  for (const key of ['nextTurn', 'nextStep']) {
    if (Array.isArray(inbox[key])) n += inbox[key].length;
  }
  return n;
}

function humanPending(agent) {
  const inbox = agent && agent.inbox;
  if (!inbox) return 0;
  let n = 0;
  for (const key of ['nextTurn', 'nextStep']) {
    const list = Array.isArray(inbox[key]) ? inbox[key] : [];
    for (const m of list) if (m && isHumanSource(m.source)) n += 1;
  }
  return n;
}

function errInfo(e) {
  if (!e) return { code: '', reason: '', message: '' };
  if (typeof e === 'string') return { code: '', reason: '', message: e };
  const code = String(e.code || (e.error && e.error.code) || '');
  const reason = String(e.reason || (e.data && e.data.reason) || (e.details && e.details.reason) || '');
  const message = String(e.message || (e.error && e.error.message) || e || '');
  return { code, reason, message: clipText(message, 300) };
}

function requestIdFor(sid, anchor) {
  const hex = createHash('sha256').update(String(sid) + '|' + String(anchor) + '|continue').digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}

function fail(status, code, message, report) {
  return report ? { ok: false, status, code, message, report } : { ok: false, status, code, message };
}

function actionLabel(action) {
  return action === 'pause' ? '暂停' : action === 'terminate' ? '终止' : '继续';
}

function waitIdle(agent, ms) {
  if (!agent || agent.status !== 'running') return Promise.resolve();
  if (typeof agent.whenIdle !== 'function') return sleep(ms);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, Math.max(0, ms));
    try {
      Promise.resolve(agent.whenIdle()).then(finish, finish);
    } catch { finish(); }
  });
}

export function createControl(ctx, hub) {
  const locks = new Map();
  const recentContinue = new Map();
  let autoResumeStarted = false;
  let autoResumeAbort = null;
  let autoView = null;

  function noteDegraded(report, code, error) {
    if (report && Array.isArray(report.degraded) && !report.degraded.includes(code)) report.degraded.push(code);
    if (report && Array.isArray(report.errors) && error) report.errors.push(code + ': ' + errInfo(error).message);
  }

  function isSubagentSession(sid) {
    try {
      const sessions = svc(ctx, 'sessions');
      const s = sessions && typeof sessions.get === 'function' ? sessions.get(sid) : null;
      if (s && s.header && s.header.origin === 'subagent') return true;
    } catch { /* ignore */ }
    try {
      const events = hub && typeof hub.readEvents === 'function' ? hub.readEvents(sid) : null;
      if (Array.isArray(events)) {
        for (const ev of events.slice(0, 6)) {
          const d = ev && ev.data;
          if (!d || typeof d !== 'object') continue;
          if (d.origin === 'subagent') return true;
          if (d.header && d.header.origin === 'subagent') return true;
        }
      }
    } catch { /* ignore */ }
    return false;
  }

  async function resolveAgent(sid) {
    const sc = svc(ctx, 'sessionController');
    if (sc && typeof sc.resolveAgent === 'function') {
      try {
        const r = await sc.resolveAgent(sid);
        if (r && r.agent) return { agent: r.agent };
        if (r && r.error) return { error: r.error };
      } catch (e) {
        const info = errInfo(e);
        // 会话找不到 / 加载失败：不再往下猜；其它意外错误也按错误返回，由调用方决定是否回落。
        if (info.code || /not.?found|unknown session|no such session/i.test(info.message)) return { error: e };
      }
    }
    const agents = svc(ctx, 'agents');
    if (agents && typeof agents.resolveAgent === 'function') {
      try {
        const r = await agents.resolveAgent(sid);
        if (r && r.agent) return { agent: r.agent };
        if (r && r.error) return { error: r.error };
      } catch (e) { return { error: e }; }
    }
    const direct = agents && typeof agents.get === 'function' ? agents.get(sid) : null;
    if (direct) return { agent: direct };
    return { error: { code: 'session/not-found', message: '会话未在运行，无法加载' } };
  }

  function goalOf(agent) {
    const goals = svc(ctx, 'goals');
    if (!goals || typeof goals.get !== 'function' || !agent) return { goals: null, goal: null };
    try { return { goals, goal: goals.get(agent) || null }; } catch { return { goals, goal: null }; }
  }

  function clearWakeMessages(agent) {
    const inbox = agent && agent.inbox;
    if (!inbox || typeof inbox.remove !== 'function') return 0;
    let n = 0;
    for (const key of ['nextTurn', 'nextStep']) {
      const list = Array.isArray(inbox[key]) ? inbox[key].slice() : [];
      for (const m of list) {
        if (!m || isHumanSource(m.source) || m.id == null) continue;
        try { if (inbox.remove(m.id)) n += 1; } catch { /* ignore */ }
      }
    }
    return n;
  }

  async function listRunningChildren(sid, report) {
    const subs = svc(ctx, 'subagents');
    if (!subs || typeof subs.listDescendants !== 'function' || typeof subs.interrupt !== 'function') return null;
    try {
      const rows = await subs.listDescendants(sid);
      if (!Array.isArray(rows)) return [];
      return rows
        .filter((r) => r && r.kind === 'child' && r.activity === 'running' && typeof r.id === 'string' && r.id !== sid)
        .sort((a, b) => (Number(b.depth) || 0) - (Number(a.depth) || 0));
    } catch (e) {
      noteDegraded(report, 'subagents-list-failed', e);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // 暂停 / 终止
  // -------------------------------------------------------------------------
  async function doStop(sid, action) {
    const label = actionLabel(action);
    if (isSubagentSession(sid)) return fail(409, 'subagent-session', '子智能体会话由上级会话管理，不能在它的进度条上' + label);
    let resolved = await resolveAgent(sid);
    if (!resolved.agent) return fail(404, 'session-not-running', '会话当前没有在运行，无需' + label);
    let agent = resolved.agent;
    if (action === 'pause') {
      const queued = humanPending(agent);
      if (queued > 0) return fail(409, 'queue-not-empty', '队列里还有 ' + queued + ' 条待发消息，暂停会保留它们继续发送；请等它发完，或改用「终止」');
    }
    const report = {
      action, sessionId: sid, rounds: 0, goalPaused: false, subagentsInterrupted: 0,
      wakeMessagesCleared: 0, clearedQueued: 0, degraded: [], errors: [], durationMs: 0,
    };
    const startedAt = Date.now();
    const deadline = startedAt + QUIESCE_TIMEOUT_MS;
    const subs = svc(ctx, 'subagents');
    const subagentsAvailable = !!(subs && typeof subs.listDescendants === 'function' && typeof subs.interrupt === 'function');
    if (!subagentsAvailable) noteDegraded(report, 'subagents-service-unavailable', null);
    const interruptedIds = new Set();
    let clearedWake = 0;
    let clearedQueued = 0;

    const finishReport = () => {
      report.subagentsInterrupted = interruptedIds.size;
      report.wakeMessagesCleared = clearedWake;
      report.clearedQueued = action === 'terminate' ? clearedQueued : 0;
      report.durationMs = Date.now() - startedAt;
    };

    while (true) {
      report.rounds += 1;
      const again = await resolveAgent(sid);
      if (again.agent) agent = again.agent;

      // 1) 暂停 active 目标：阻止目标驱动在本轮结束后自动开下一轮。
      const g = goalOf(agent);
      if (g.goals && g.goal && g.goal.phase === 'active' && typeof g.goals.pause === 'function') {
        try {
          await g.goals.pause(agent, { id: g.goal.id, revision: g.goal.revision });
          report.goalPaused = true;
        } catch (e) {
          if (!/already paused/i.test(errInfo(e).message)) noteDegraded(report, 'goal-pause-failed', e);
        }
      }

      // 2) 中断运行中的后代（先深后浅）。
      if (subagentsAvailable) {
        const running = await listRunningChildren(sid, report);
        if (Array.isArray(running)) {
          for (const row of running) {
            try {
              await subs.interrupt(row.id, { kind: 'user' });
              interruptedIds.add(row.id);
            } catch (e) {
              noteDegraded(report, 'subagent-interrupt-failed', e);
            }
          }
        }
      }

      // 3) 暂停：清掉非人工唤醒消息（保留人工队列）。
      if (action === 'pause') {
        try { clearedWake += clearWakeMessages(agent); } catch { /* ignore */ }
      }

      // 4) 取消本轮 / 清空队列。
      const wasRunning = !!(agent && agent.status === 'running');
      if (action === 'terminate') {
        const pendingBefore = pendingAll(agent);
        if (wasRunning && typeof agent.cancel === 'function') {
          try {
            await agent.cancel({ kind: 'hook', reason: TERMINATE_MARKER }, { keepInbox: false });
          } catch (e) { noteDegraded(report, 'cancel-failed', e); }
        }
        const left = pendingAll(agent);
        if (left > 0 && agent.inbox && typeof agent.inbox.clear === 'function') {
          try { await agent.inbox.clear(); } catch (e) { noteDegraded(report, 'inbox-clear-failed', e); }
        }
        clearedQueued += pendingBefore;
      } else if (wasRunning && typeof agent.cancel === 'function') {
        try {
          await agent.cancel({ kind: 'user' }, { keepInbox: true });
        } catch (e) { noteDegraded(report, 'cancel-failed', e); }
      }

      // 5) 等空闲 + 稳定窗口。
      const remaining = deadline - Date.now();
      if (agent && agent.status === 'running') await waitIdle(agent, Math.min(Math.max(0, remaining), IDLE_WAIT_MS));
      await sleep(SETTLE_GRACE_MS);

      // 6) 复查：仍有回合或子任务在跑？
      const third = await resolveAgent(sid);
      if (third.agent) agent = third.agent;
      const stillRunning = !!(agent && agent.status === 'running');
      if (action === 'pause' && agent && humanPending(agent) > 0) {
        finishReport();
        return fail(409, 'resumed-by-queue', '暂停过程中有新的待发消息进入队列，本轮已重新开始；如仍需暂停请稍后再试', report);
      }
      let childrenRunning = [];
      if (subagentsAvailable) {
        const rows = await listRunningChildren(sid, null);
        childrenRunning = Array.isArray(rows) ? rows.map((r) => r.id) : [];
      }
      if (!stillRunning && childrenRunning.length === 0) break;
      if (Date.now() >= deadline || report.rounds >= MAX_ROUNDS) {
        finishReport();
        return fail(409, 'not-quiescent', '未能确认本轮已完全停止（仍有运行中的回合或子任务），请稍后再试或查看宿主状态', report);
      }
    }

    // 收尾：暂停成功后再确认一次队列没有被新的人工消息顶起来。
    const finalResolved = await resolveAgent(sid);
    if (finalResolved.agent) agent = finalResolved.agent;
    if (action === 'pause' && agent && humanPending(agent) > 0) {
      finishReport();
      return fail(409, 'resumed-by-queue', '暂停过程中有新的待发消息进入队列，本轮已重新开始；如仍需暂停请稍后再试', report);
    }
    finishReport();
    return { ok: true, status: 200, state: action === 'pause' ? 'stopped' : 'terminated', via: action, report };
  }

  // -------------------------------------------------------------------------
  // 继续
  // -------------------------------------------------------------------------
  async function tryAutoResume(sid, report) {
    const ar = svc(ctx, 'sessionAutoResume');
    if (!ar || typeof ar.watch !== 'function' || typeof ar.decide !== 'function') return { hit: false };
    if (!autoResumeStarted) {
      autoResumeStarted = true;
      try {
        autoResumeAbort = new AbortController();
        const iter = ar.watch(autoResumeAbort.signal);
        (async () => {
          try {
            for await (const view of iter) autoView = view;
          } catch { /* watch 结束或服务停止 */ }
        })();
      } catch (e) {
        autoResumeStarted = false;
        noteDegraded(report, 'auto-resume-watch-failed', e);
        return { hit: false };
      }
    }
    const waitUntil = Date.now() + AUTO_RESUME_WAIT_MS;
    while (!autoView && Date.now() < waitUntil) await sleep(15);
    const view = autoView;
    const items = view && Array.isArray(view.items) ? view.items : [];
    const item = items.find((it) => it && it.sessionId === sid && it.status === 'awaiting-decision');
    if (!item) return { hit: false };
    try {
      await ar.decide({ resume: [sid], dismiss: [], acknowledge: [] });
      return { hit: true };
    } catch (e) {
      noteDegraded(report, 'auto-resume-decide-failed', e);
      return { hit: false };
    }
  }

  function agentAnchor(agent, sid) {
    const seq = agent && agent.session ? Number(agent.session.seq) : NaN;
    if (Number.isFinite(seq) && seq >= 0) return String(seq);
    try {
      const events = hub && typeof hub.readEvents === 'function' ? hub.readEvents(sid) : null;
      if (Array.isArray(events)) return String(events.length);
    } catch { /* ignore */ }
    return '0';
  }

  async function promptWithTimeout(sc, request) {
    let timer = null;
    let timedOut = false;
    const ac = new AbortController();
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; try { ac.abort(); } catch { /* ignore */ } resolve({ timedOut: true }); }, PROMPT_TIMEOUT_MS);
    });
    try {
      const call = Promise.resolve().then(() => sc.prompt(request, ac.signal));
      const winner = await Promise.race([call.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error })), timeout]);
      if (winner.timedOut) return { ok: false, error: { code: 'prompt-timeout', reason: '', message: '提交继续请求超时（' + PROMPT_TIMEOUT_MS + 'ms 未返回）' } };
      return winner;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function doContinue(sid) {
    if (isSubagentSession(sid)) return fail(409, 'subagent-session', '子智能体会话由上级会话管理，请在上级会话继续');
    const report = { action: 'continue', sessionId: sid, degraded: [], errors: [], durationMs: 0 };
    const startedAt = Date.now();
    const finish = (result) => { report.durationMs = Date.now() - startedAt; return { ...result, report }; };

    // 1) 原生自动续跑候选：宿主重启后卡在「等待决定」的会话，代为点「恢复」。
    const ar = await tryAutoResume(sid, report);
    if (ar.hit) {
      recentContinue.set(sid, Date.now());
      return finish({ ok: true, status: 200, via: 'auto-resume' });
    }

    // 2) 解析 agent（必要时由宿主加载历史会话）。
    const resolved = await resolveAgent(sid);
    if (!resolved.agent) {
      const info = errInfo(resolved.error);
      return finish(fail(404, info.code || 'session-not-running', '无法继续：会话未能加载或已不存在' + (info.message ? '（' + info.message + '）' : '')));
    }
    let agent = resolved.agent;

    // 3) 已经在跑：幂等成功。
    if (agent.status === 'running') return finish({ ok: true, status: 200, via: 'already-running' });

    // 4) 队列里已经有人工待发消息：等它自己发，不重复投递。
    if (humanPending(agent) > 0) return finish({ ok: true, status: 200, via: 'queued-message' });

    // 5) 连续点击去重：刚提交过继续，且回合还没起来（或已经瞬间做完）时不再重复投递。
    const lastAt = recentContinue.get(sid) || 0;
    if (Date.now() - lastAt < CONTINUE_DEDUPE_MS) return finish({ ok: true, status: 200, via: 'deduped' });

    // 6) 暂停/停止中的目标：resume 会重新武装目标驱动，由它接着跑下一轮。
    const g = goalOf(agent);
    if (g.goals && g.goal && (g.goal.phase === 'paused' || g.goal.phase === 'active') && typeof g.goals.resume === 'function') {
      try {
        await g.goals.resume(agent, { id: g.goal.id, revision: g.goal.revision });
        recentContinue.set(sid, Date.now());
        return finish({ ok: true, status: 200, via: 'goal' });
      } catch (e) {
        const info = errInfo(e);
        if (info.code === 'GOAL_INVALID_TRANSITION' && /already active and armed/i.test(info.message)) {
          recentContinue.set(sid, Date.now());
          return finish({ ok: true, status: 200, via: 'goal', detail: 'already-armed' });
        }
        noteDegraded(report, 'goal-resume-failed', e);
      }
    }

    // 7) 原生「继续生成」：空内容 + mode:'queue'，只在宿主判定可续（CONTINUABLE_FAILURES）时接受。
    const sc = svc(ctx, 'sessionController');
    if (!sc || typeof sc.prompt !== 'function') return finish(fail(503, 'service-unavailable', '无法继续：宿主未提供 sessionController.prompt 服务'));
    const anchor = agentAnchor(agent, sid);
    const requestId = requestIdFor(sid, anchor);
    const nativeRes = await promptWithTimeout(sc, { requestId, sessionId: sid, mode: 'queue', content: [] });
    if (nativeRes.ok) {
      recentContinue.set(sid, Date.now());
      return finish({ ok: true, status: 200, via: 'native-retry' });
    }
    const nErr = errInfo(nativeRes.error);
    const notContinuable = nErr.reason === 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT' || /NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT/.test(nErr.message);
    if (!notContinuable) {
      if (nErr.code === 'session/agent-busy' && /pending|queue|人工|人工/i.test(nErr.message) && humanPending(agent) > 0) {
        return finish({ ok: true, status: 200, via: 'queued-message' });
      }
      return finish(fail(nErr.code === 'session/agent-busy' ? 409 : 502, nErr.code || 'continue-failed', '继续失败：' + (nErr.message || '宿主拒绝了继续请求')));
    }

    // 8) 回落：发一条普通的「接着做」follow-up（新开一轮，历史上下文仍在，不用重新下达命令）。
    const textRes = await promptWithTimeout(sc, { requestId, sessionId: sid, mode: 'queue', content: [{ type: 'text', text: CONTINUE_TEXT }] });
    if (textRes.ok) {
      recentContinue.set(sid, Date.now());
      return finish({ ok: true, status: 200, via: 'text-continue' });
    }
    const tErr = errInfo(textRes.error);
    return finish(fail(tErr.code === 'session/agent-busy' ? 409 : 502, tErr.code || 'continue-failed', '继续失败：' + (tErr.message || '宿主拒绝了继续请求')));
  }

  async function handle(sid, action) {
    if (typeof sid !== 'string' || !sid || sid.length > 200) return fail(400, 'bad-request', '缺少有效的 sessionId');
    if (action !== 'pause' && action !== 'terminate' && action !== 'continue') return fail(400, 'bad-request', 'action 必须是 pause / terminate / continue');
    const existing = locks.get(sid);
    if (existing) {
      if (existing.action === action) return existing.promise;
      return fail(409, 'pending', '该会话已有「' + actionLabel(existing.action) + '」操作进行中，请稍候再试');
    }
    const promise = (async () => {
      try {
        return action === 'continue' ? await doContinue(sid) : await doStop(sid, action);
      } catch (e) {
        const info = errInfo(e);
        return fail(500, info.code || 'internal', '操作失败：' + (info.message || '未知错误'));
      } finally {
        locks.delete(sid);
      }
    })();
    locks.set(sid, { action, promise });
    return promise;
  }

  /**
   * 控制按钮可用性。live 是「这一轮」的摘要（进度条传当前实况，轮末提示条传第 N 轮摘要）；
   * currentState 可选：当前会话最新实况状态（/turn 用）。当最新实况还在跑时，历史轮次不再给「继续」按钮，
   * 避免用户对已经恢复运行的会话重复下达继续指令。
   */
  function describe(sid, live, currentState) {
    let canControl = true;
    try { if (isSubagentSession(sid)) canControl = false; } catch { /* ignore */ }
    let pending = 0;
    if (canControl) {
      try {
        const agents = svc(ctx, 'agents');
        const agent = agents && typeof agents.get === 'function' ? agents.get(sid) : null;
        if (agent) pending = humanPending(agent);
      } catch { /* ignore */ }
    }
    const out = { available: true, canControl, pendingHuman: pending };
    const state = live && live.state ? String(live.state) : '';
    const running = state === 'running';
    out.canPause = canControl && running && pending === 0;
    out.canTerminate = canControl && running;
    const liveNow = currentState == null ? state : String(currentState);
    out.canContinue = canControl && liveNow !== 'running' && (state === 'stopped' || state === 'terminated' || state === 'interrupted' || state === 'failed' || state === 'truncated' || state === 'paused');
    out.busy = locks.has(sid) ? locks.get(sid).action : '';
    return out;
  }

  function dispose() {
    try { if (autoResumeAbort) autoResumeAbort.abort(); } catch { /* ignore */ }
    autoResumeAbort = null;
    autoView = null;
    autoResumeStarted = false;
    locks.clear();
    recentContinue.clear();
  }

  return { handle, describe, dispose };
}

export default { createControl };
