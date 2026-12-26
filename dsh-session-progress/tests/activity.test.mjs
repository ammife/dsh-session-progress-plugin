// 会话实况 · 纯函数单测：活动摘要 / 自适应进展线 / 阶段与预计时间。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeActivity, LIVE_MILESTONES,
  deriveTiming, withTiming, formatDurationMs, formatClockTime, STAGE_TYPICAL_MS,
  TODO_ITEM_TYPICAL_MS, LINE_KINDS, eventsUpToTurn, assessSummaryComplexity,
} from '../shared/activity.js';

const T0 = Date.parse('2026-12-25T10:00:00.000Z');

function ev(type, data, offsetMs = 0) {
  return { type, data, time: T0 + offsetMs };
}

function assistant(seq, text) {
  return ev('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } }, seq);
}

function toolCall(seq, name, args) {
  return ev('tool/call', { name, arguments: JSON.stringify(args || {}) }, seq);
}

test('空事件流：暂无活动，进度为 0', () => {
  const a = summarizeActivity([]);
  assert.equal(a.state, 'empty');
  assert.equal(a.percent, 0);
  assert.equal(a.lastActivityAt, null);
  assert.equal(a.turns, 0);
  assert.equal(a.toolCalls, 0);
});

test('运行中的真实会话：阶段随工具证据推进，阶段内随步骤与工具调用继续增长', () => {
  const early = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('user/message', { content: '修一下登录问题' }, 1),
    ev('step/start', {}, 2),
    toolCall(3, 'ops_inspect_local_file', { path: 'a.js' }),
    assistant(4, '我先看一下代码。'),
  ]);
  assert.equal(early.state, 'running');
  assert.equal(early.phase, 'understanding');
  assert.ok(early.percent > 0 && early.percent < 20, `阶段内推进应落在当前阶段：${early.percent}`);
  assert.equal(early.activeSteps, 1);
  assert.equal(early.activeToolCalls, 1);
  assert.equal(early.lastAssistantText, '我先看一下代码。');

  const mid = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('user/message', { content: '修一下登录问题' }, 1),
    ev('step/start', {}, 2),
    toolCall(3, 'todo_write', { todos: [] }),
    ev('step/start', {}, 4),
    toolCall(5, 'edit', { path: 'a.js' }),
    ev('step/start', {}, 6),
    toolCall(7, 'ops_bash', { command: 'node --test tests/login.test.mjs' }),
    ev('step/start', {}, 8),
    toolCall(9, 'read', { path: 'b.js' }),
    assistant(10, '已改完并跑了一轮测试，正在补边界用例。'),
  ]);
  assert.equal(mid.state, 'running');
  assert.equal(mid.phase, 'testing');
  assert.ok(mid.percent >= 64 && mid.percent < 80, `测试阶段进度应在 [64,80)：${mid.percent}`);
  assert.ok(mid.percent > early.percent);
  assert.equal(mid.turns, 1);
  assert.equal(mid.steps, 4);
  assert.equal(mid.toolCalls, 4);
  assert.equal(mid.activeSteps, 4);
  assert.equal(mid.activeToolCalls, 4);
  assert.equal(mid.evidence.plan, true);
  assert.equal(mid.evidence.code, true);
  assert.equal(mid.evidence.test, true);
});

test('运行中进度按本轮待办完成度走：待办推进，进度随之增长，不再按工具调用次数瞎涨', () => {
  const base = [
    ev('turn/start', { turn: 1 }, 0),
    ev('user/message', { content: '实现导出功能' }, 1),
    toolCall(2, 'write', { path: 'export.js' }),
  ];
  const todo = (done, doing, at) => ev('todo/write', { todos: [
    { content: '理解需求', status: done >= 1 ? 'completed' : doing === 1 ? 'in_progress' : 'pending' },
    { content: '写实现', status: done >= 2 ? 'completed' : doing === 2 ? 'in_progress' : 'pending' },
    { content: '补测试', status: done >= 3 ? 'completed' : doing === 3 ? 'in_progress' : 'pending' },
    { content: '提交', status: done >= 4 ? 'completed' : doing === 4 ? 'in_progress' : 'pending' },
  ] }, at);
  const p1 = summarizeActivity([...base, todo(0, 1, 3)]);
  const p2 = summarizeActivity([...base, todo(1, 2, 3)]);
  const p3 = summarizeActivity([...base, todo(2, 3, 3)]);
  const p4 = summarizeActivity([...base, todo(3, 4, 3)]);
  const p5 = summarizeActivity([...base, todo(4, 0, 3)]);
  assert.equal(p1.percent, 13, '0 完成 + 1 进行中(0.5) / 4 = 13%');
  assert.equal(p2.percent, 38);
  assert.equal(p3.percent, 63);
  assert.equal(p4.percent, 88);
  assert.equal(p5.percent, 99, '全部完成但回合还在跑，封顶 99%，不提前宣布完成');
  assert.ok(p1.percent < p2.percent && p2.percent < p3.percent && p3.percent < p4.percent && p4.percent < p5.percent, '进度随待办真实推进单调增长');
  assert.equal(p3.progressBasis, 'todo');
  assert.equal(p3.todoDone, 2);
  assert.equal(p3.todoTotal, 4);
  assert.equal(p3.todoNow, '补测试');
  // 没有 todo 时：同一阶段里堆再多 step/read 也不会把百分比吹高，基数就是证据阶段。
  const noTodoA = summarizeActivity(base);
  const noTodoB = summarizeActivity([...base, ev('step/start', {}, 3), ev('step/start', {}, 4), toolCall(5, 'read', { path: 'x.js' }), ev('step/start', {}, 6)]);
  assert.equal(noTodoA.progressBasis, 'stage');
  assert.equal(noTodoA.percent, noTodoB.percent, '同阶段无新证据，进度不涨');
});

test('回合正常结束：进入「本轮结束」，本轮证据保留，进度不冒充完成也不跌回开头', () => {
  const a = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('user/message', { content: '加一个校验' }, 1),
    toolCall(2, 'write', { path: 'a.js' }),
    toolCall(3, 'ops_bash', { command: 'npm run test:targeted -- tests/a.test.mjs' }),
    ev('turn/end', { reason: 'completed' }, 4),
  ]);
  assert.equal(a.state, 'ended');
  assert.equal(a.stateLabel, '本轮结束');
  assert.equal(a.phase, 'testing');
  assert.equal(a.phaseLabel, '已完成');
  assert.equal(a.percent, 100, '没有待办列表的本轮正常结束：按 100% 收口，但状态是「本轮结束」不是「已交付」');
  assert.equal(a.progressBasis, 'final');
  assert.equal(a.activeToolCalls, 0);
  assert.equal(a.turnToolCalls, 2);
  assert.equal(a.lastTurnEnd, 'completed');
});

test('回合被中断：标记为已中断', () => {
  const a = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('user/message', { content: '重构一下' }, 1),
    toolCall(2, 'edit', { path: 'a.js' }),
    ev('turn/end', { reason: 'interrupted' }, 3),
  ]);
  assert.equal(a.state, 'interrupted');
  assert.equal(a.stateLabel, '已中断');
  assert.equal(a.phase, 'coding');
  assert.equal(a.percent, 40);
  assert.equal(a.lastTurnEnd, 'interrupted');
});

test('提交/合并完成且回合正常结束：本轮已交付 100%', () => {
  const a = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('user/message', { content: '提交修复' }, 1),
    toolCall(2, 'edit', { path: 'a.js' }),
    toolCall(3, 'ops_bash', { command: 'node --test tests/a.test.mjs' }),
    toolCall(4, 'ops_bash', { command: 'git add -A && git commit -m "fix: a"' }),
    ev('turn/end', { reason: 'completed' }, 5),
  ]);
  assert.equal(a.state, 'delivered');
  assert.equal(a.stateLabel, '本轮已交付');
  assert.equal(a.phase, 'done');
  assert.equal(a.percent, 100);
  assert.equal(a.phaseLabel, '已交付');
});

test('未知工具的调用记录不会被当作真实推进证据（只认真实会话行为）', () => {
  const a = summarizeActivity([
    ev('turn/start', {}, 0),
    toolCall(1, 'legacy_task_board', { action: 'create_task', title: 't', goal: 'g' }),
    toolCall(2, 'legacy_task_board', { action: 'submit_plan', subtasks: [] }),
    toolCall(3, 'legacy_task_board', { action: 'submit_self_check', subtaskId: 'S1', checks: [] }),
    toolCall(4, 'legacy_task_board', { action: 'submit_testing', layers: {} }),
    toolCall(5, 'legacy_task_board', { action: 'submit_review', role: 'reviewer', summary: 'ok' }),
    toolCall(6, 'legacy_task_board', { action: 'submit_release', version: '1.0.0' }),
    ev('turn/end', { reason: 'completed' }, 7),
  ]);
  assert.deepEqual(a.evidence, { plan: false, code: false, test: false, review: false, release: false });
  assert.notEqual(a.state, 'delivered', '没有真实证据时不能因未知工具调用被判为已交付');
  assert.equal(a.lineKind, 'adhoc', '没有待办时固定走无计划任务两点线');
});

test('真实会话标题从 session/title 事件读取', () => {
  const a = summarizeActivity([ev('session/title', { title: '修复导出乱码问题' }, 0), ev('turn/start', {}, 1)]);
  assert.equal(a.title, '修复导出乱码问题');
});

test('里程碑阈值保持有序：需求分析 < 方案设计 < 编码实现 < 测试验证 < 代码审查 < 发布交付', () => {
  const bases = LIVE_MILESTONES.map((m) => m.base);
  assert.deepEqual(bases, [10, 20, 40, 64, 80, 90]);
  for (let i = 0; i < LIVE_MILESTONES.length - 1; i++) assert.ok(LIVE_MILESTONES[i].next <= LIVE_MILESTONES[i + 1].base);
});

test('预计时间与进展线：本轮有待办时按任务计划逐节点排预计完成时刻（plan），六阶段仍保留', () => {
  const base = [
    ev('turn/start', {}, 0),
    toolCall(1, 'read', { file_path: 'src/a.js' }),
    toolCall(2, 'edit', { file_path: 'src/a.js', old_string: 'a', new_string: 'b' }),
    toolCall(3, 'bash', { command: 'npm test' }),
    ev('todo/write', { todos: [
      { content: '理解需求', status: 'completed' },
      { content: '写实现', status: 'completed' },
      { content: '补测试', status: 'in_progress' },
      { content: '提交', status: 'pending' },
    ] }, 4),
  ];
  const now = T0 + 10 * 60_000;
  const a = summarizeActivity(base, { now });
  assert.equal(a.state, 'running');
  assert.equal(a.percent, 63);
  assert.equal(a.progressBasis, 'todo');
  // 本轮已用时长
  assert.equal(a.turnElapsedMs, 10 * 60_000);
  assert.equal(a.turnElapsedText, '10 分');
  // 本轮有待办 → 进展线是任务自己的计划节点（每个任务按自己的待办长线，而不是固定六阶段）
  assert.equal(a.lineKind, 'plan');
  assert.equal(a.line.kind, LINE_KINDS.PLAN);
  assert.equal(a.line.kindLabel, '按任务计划');
  assert.deepEqual(a.line.nodes.map((n) => n.label), ['理解需求', '写实现', '补测试', '提交']);
  assert.deepEqual(a.line.nodes.map((n) => n.state), ['done', 'done', 'current', 'pending']);
  assert.equal(a.line.precision, 'typical');
  assert.equal(a.line.completedCount, 2);
  assert.equal(a.line.totalCount, 4);
  // 没有观测到本任务节点用时 → 典型单项 3 分 30 秒排期：当前节点已跑 10 分钟（超过典型用时）→ 立刻可完成；「提交」+210 秒
  assert.equal(TODO_ITEM_TYPICAL_MS, 210_000);
  assert.equal(a.line.nodes[1].etaAt, null, '已完成节点不带预计时间');
  assert.equal(a.line.nodes[2].etaMs, 0);
  assert.equal(a.line.nodes[3].etaMs, 210_000);
  assert.equal(Date.parse(a.line.nodes[3].etaAt) - now, 210_000);
  assert.equal(a.line.nodes[2].etaAt, new Date(now).toISOString());
  // 整轮 ETA = 最后一个节点的预计完成时刻
  assert.equal(a.etaBasis, 'plan');
  assert.match(a.etaBasisLabel, /按任务计划工程量（4 项，权重合计 3\.8）与典型单项基准 3 分 30 秒（单位权重）推算每一步结束时间（完成后自动校准）/);
  assert.equal(a.etaMs, 210_000);
  assert.equal(a.etaText, '预计还需约 4 分钟');
  assert.equal(a.etaAt, new Date(now + 210_000).toISOString());
  assert.equal(a.etaOverdue, false);
  // 六阶段（stages）仍作为本轮阶段视角保留（与进展线是两回事）
  assert.equal(a.phaseCount, 6);
  assert.equal(a.phaseIndex, 4);
  assert.deepEqual(a.stages.map((s) => s.key), ['understanding', 'planning', 'coding', 'testing', 'reviewing', 'delivering']);
  assert.deepEqual(a.stages.map((s) => s.state), ['done', 'done', 'done', 'current', 'pending', 'pending']);
  assert.equal(a.stages[3].label, '测试验证');
});

test('预计时间：无待办时按本会话最近已完成轮次用时推算（history），超出则提示即将完成', () => {
  const events = [
    // 第 1 轮：100 秒
    ev('turn/start', {}, 0),
    assistant(50_000, '第一轮'),
    ev('turn/end', { reason: { kind: 'completed' } }, 100_000),
    // 第 2 轮：200 秒
    ev('turn/start', {}, 200_000),
    assistant(300_000, '第二轮'),
    ev('turn/end', { reason: { kind: 'completed' } }, 400_000),
    // 第 3 轮：进行中
    ev('turn/start', {}, 400_000),
    toolCall(401_000, 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' }),
  ];
  const running = summarizeActivity(events, { now: T0 + 400_000 + 50_000 });
  assert.equal(running.state, 'running');
  assert.equal(running.recentAvgTurnMs, 150_000);
  assert.equal(running.historyTurns, 2);
  assert.equal(running.etaBasis, 'history');
  assert.equal(running.etaMs, 100_000);
  assert.equal(running.etaText, '预计还需约 2 分钟');
  assert.equal(running.etaOverdue, false);
  assert.match(running.etaBasisLabel, /最近 2 轮平均用时 2 分 30 秒/);
  assert.equal(running.turnElapsedMs, 50_000);
  assert.equal(running.turnElapsedText, '50 秒');

  // 已用 160 秒 > 平均 150 秒 → 不出现负数，提示即将完成
  const overdue = summarizeActivity(events, { now: T0 + 400_000 + 160_000 });
  assert.equal(overdue.etaBasis, 'history');
  assert.equal(overdue.etaMs, 0);
  assert.equal(overdue.etaOverdue, true);
  assert.equal(overdue.etaText, '已超出估算用时，即将完成');
  assert.equal(overdue.turnElapsedText, '2 分 40 秒');
});

test('预计时间：既无待办也无历史轮次时按阶段经验值粗估（stage）', () => {
  assert.equal(STAGE_TYPICAL_MS.coding, 15 * 60_000);
  const events = [
    ev('turn/start', {}, 0),
    toolCall(1, 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' }),
  ];
  const a = summarizeActivity(events, { now: T0 + 60_000 });
  assert.equal(a.state, 'running');
  assert.equal(a.phase, 'coding');
  assert.equal(a.etaBasis, 'stage');
  // 本轮只改了几行代码 → 识别为轻量任务，编码实现阶段经验值 15 分钟 × 0.7 = 10.5 分钟，已用 1 分钟 → 还剩约 9.5 分钟
  assert.equal(a.complexity.key, 'light');
  assert.equal(a.etaMs, 570_000);
  assert.equal(a.etaText, '预计还需约 10 分钟');
  assert.equal(a.etaBasisLabel, '还没有历史轮次用时，按阶段经验值粗估（任务复杂度：轻量）（无计划任务）');
  assert.equal(a.recentAvgTurnMs, null);
  assert.equal(a.historyTurns, 0);
  // 没有待办 → 无计划任务两点线，不按工程阶段命名
  assert.equal(a.lineKind, 'adhoc');
  assert.deepEqual(a.line.nodes.map((n) => n.label), ['开始处理', '完成回复']);
  assert.deepEqual(a.line.nodes.map((n) => n.state), ['current', 'pending']);
  assert.equal(a.line.nodes[1].etaAt, null);
});

test('本轮结束后不估 ETA、只给实际用时；同一输入同一时刻结果可复现', () => {
  const events = [
    ev('turn/start', {}, 0),
    toolCall(1, 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' }),
    ev('turn/end', { reason: { kind: 'completed' } }, 125_000),
  ];
  const ended = summarizeActivity(events, { now: T0 + 999_999 });
  assert.equal(ended.state, 'ended');
  assert.equal(ended.turnElapsedMs, 125_000);
  assert.equal(ended.turnElapsedText, '2 分 5 秒');
  assert.equal(ended.etaMs, null);
  assert.equal(ended.etaText, '');
  assert.equal(ended.etaBasis, null);
  assert.equal(ended.etaAt, null);
  // 结束后阶段停在编码实现（当前），不再往前虚推
  assert.deepEqual(ended.stages.map((s) => s.state), ['done', 'done', 'current', 'pending', 'pending', 'pending']);

  const live = events.slice(0, 2);
  const now = T0 + 30_000;
  assert.deepEqual(summarizeActivity(live, { now }), summarizeActivity(live, { now }));
});

test('withTiming：缓存的实况摘要按当前时间重算已用时长与 ETA，不改入参', () => {
  const events = [
    ev('turn/start', {}, 0),
    toolCall(1, 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' }),
  ];
  const base = summarizeActivity(events, { now: T0 + 10_000 });
  assert.equal(base.turnElapsedMs, 10_000);
  assert.equal(base.turnElapsedText, '10 秒');
  assert.equal(base.etaBasis, 'stage');
  const later = withTiming(base, T0 + 70_000);
  assert.equal(base.turnElapsedMs, 10_000);
  assert.equal(later.turnElapsedMs, 70_000);
  assert.equal(later.turnElapsedText, '1 分 10 秒');
  assert.ok(later.etaMs < base.etaMs, '已用更久，剩余应更少');
  assert.equal(later.etaBasis, 'stage');
  // 非运行态只保留实际用时，不重估 ETA
  const ended = withTiming({
    ...base, state: 'ended', percent: 100, turnEndedAt: new Date(T0 + 90_000).toISOString(),
  }, T0 + 999_999);
  assert.equal(ended.turnElapsedMs, 90_000);
  assert.equal(ended.etaMs, null);
  assert.equal(ended.etaText, '');
});

test('formatDurationMs 与 deriveTiming 的边界输入', () => {
  assert.equal(formatDurationMs(8_000), '8 秒');
  assert.equal(formatDurationMs(150_000), '2 分 30 秒');
  assert.equal(formatDurationMs(3_900_000), '1 小时 5 分');
  assert.equal(formatDurationMs(-1), '');
  assert.equal(formatDurationMs(null), '');
  assert.deepEqual(deriveTiming(null), {
    turnElapsedMs: null, turnElapsedText: '', etaMs: null, etaBasis: null, etaBasisLabel: '', etaAt: null, etaOverdue: false, etaText: '',
  });
  // 第一秒不外推（避免除以很小的时间产生荒谬 ETA）
  const early = deriveTiming({
    state: 'running', phase: 'coding', percent: 63, progressBasis: 'todo', todoTotal: 4,
    turnStartedAt: new Date(T0).toISOString(),
  }, T0 + 1_000);
  assert.equal(early.turnElapsedMs, 1_000);
  assert.equal(early.etaBasis, 'stage');
  // 15 分钟经验值减去 1 秒后按 5 秒取整
  assert.equal(early.etaMs, 900_000);
  // 不到 1 分钟的 ETA
  const almost = deriveTiming({
    state: 'running', phase: 'delivering', percent: 90, progressBasis: 'stage',
    turnStartedAt: new Date(T0).toISOString(), etaText: '',
  }, T0 + 30_000);
  assert.equal(almost.etaBasis, 'stage');
  assert.equal(almost.etaMs, 270_000);
  assert.equal(almost.etaText, '预计还需约 5 分钟');
});

test('进展线：观测到本任务节点的实际用时后，按本任务自己的均值校准每一步预计完成时刻', () => {
  const events = [
    ev('turn/start', {}, 0),
    ev('todo/write', { todos: [
      { content: '步骤甲', status: 'in_progress' },
      { content: '步骤乙', status: 'pending' },
      { content: '步骤丙', status: 'pending' },
    ] }, 10_000),
    ev('todo/write', { todos: [
      { content: '步骤甲', status: 'completed' },
      { content: '步骤乙', status: 'in_progress' },
      { content: '步骤丙', status: 'pending' },
    ] }, 70_000),
    ev('todo/write', { todos: [
      { content: '步骤甲', status: 'completed' },
      { content: '步骤乙', status: 'completed' },
      { content: '步骤丙', status: 'in_progress' },
    ] }, 170_000),
  ];
  const now = T0 + 190_000; // 步骤丙刚跑 20 秒
  const a = summarizeActivity(events, { now });
  assert.equal(a.lineKind, 'plan');
  assert.equal(a.line.precision, 'calibrated');
  assert.equal(a.line.observedItems, 2);
  assert.equal(a.line.itemTypicalMs, 80_000); // (60s + 100s) / 2
  const [nA, nB, nC] = a.line.nodes;
  assert.equal(nA.state, 'done');
  assert.equal(nA.finishedAt, new Date(T0 + 70_000).toISOString());
  assert.equal(nA.durationMs, 60_000);
  assert.equal(nB.state, 'done');
  assert.equal(nB.finishedAt, new Date(T0 + 170_000).toISOString());
  assert.equal(nB.durationMs, 100_000);
  assert.equal(nC.state, 'current');
  // 丙已跑 20 秒 < 本任务均值 80 秒 → 还需 60 秒
  assert.equal(nC.etaMs, 60_000);
  assert.equal(a.line.etaMs, 60_000);
  assert.equal(a.line.etaAt, new Date(now + 60_000).toISOString());
  assert.equal(a.etaBasis, 'plan');
  assert.match(a.etaBasisLabel, /按本任务已完成 2 个计划节点的实际用时（单位工程量均值 1 分 20 秒）结合各节点工程量权重推算每一步结束时间/);
  assert.equal(a.etaText, '预计还需约 1 分钟');
  // withTiming 按绝对预计时刻重算：过 30 秒后剩余应只剩 30 秒，且不改入参
  const later = withTiming(a, now + 30_000);
  assert.equal(later.etaMs, 30_000);
  assert.equal(a.etaMs, 60_000);
});

test('进展线按任务不同而不同：有待办走任务计划线，没有计划走无计划任务两点线；上一轮待办不带进下一轮', () => {
  // 第 1 轮有完整待办；第 2 轮（随机追问）没有待办 → 看第 2 轮自己的线（adhoc），不继承第 1 轮
  const events = [
    ev('turn/start', {}, 0),
    ev('todo/write', { todos: [{ content: '一', status: 'completed' }, { content: '二', status: 'completed' }] }, 1_000),
    ev('turn/end', { reason: { kind: 'completed' } }, 5_000),
    ev('turn/start', {}, 10_000),
    toolCall(11_000, 'read', { file_path: 'a.txt' }),
  ];
  const adhoc = summarizeActivity(events, { now: T0 + 20_000 });
  assert.equal(adhoc.turnNo, 2);
  assert.equal(adhoc.todoTotal, 0);
  assert.equal(adhoc.lineKind, 'adhoc');
  assert.equal(adhoc.line.kindLabel, '无计划任务');
  assert.deepEqual(adhoc.line.nodes.map((n) => n.label), ['开始处理', '完成回复']);
  assert.deepEqual(adhoc.line.nodes.map((n) => n.state), ['current', 'pending']);
  assert.equal(adhoc.etaBasis, 'history');
  assert.match(adhoc.etaBasisLabel, /无计划任务，粗估/);
  // 第 1 轮自己的视图（结束提示条用）：两点都完成、终态 ended
  const first = summarizeActivity(eventsUpToTurn(events, 1), { now: T0 + 20_000 });
  assert.equal(first.state, 'ended');
  assert.equal(first.lineKind, 'plan');
  assert.deepEqual(first.line.nodes.map((n) => n.state), ['done', 'done']);
  assert.equal(first.line.nodes[0].finishedAt, new Date(T0 + 1_000).toISOString());

  // 不存在「工程阶段」进展线：即使出现未知工具的调用记录，没有待办时也只是无计划任务两点线
  const toolOnly = summarizeActivity([
    ev('turn/start', {}, 0),
    toolCall(1_000, 'legacy_task_board', { action: 'submit_plan', taskId: 'PD-1', subtasks: [] }),
    toolCall(2_000, 'legacy_task_board', { action: 'list' }),
  ], { now: T0 + 3_000 });
  assert.equal(toolOnly.lineKind, 'adhoc');
  assert.equal(toolOnly.line.kind, LINE_KINDS.ADHOC);
  assert.equal(toolOnly.line.kindLabel, '无计划任务');
  assert.deepEqual(toolOnly.line.nodes.map((n) => n.label), ['开始处理', '完成回复']);
  assert.notEqual(toolOnly.etaBasis, 'plan');
  assert.equal(LINE_KINDS.GATES, undefined);

  // 失败 / 中断的无计划任务：开始处理节点停在进行中，完成回复节点待定
  const failed = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('turn/end', { reason: { kind: 'error', error: { message: 'boom' } } }, 5_000),
  ], { now: T0 + 10_000 });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.lineKind, 'adhoc');
  assert.deepEqual(failed.line.nodes.map((n) => n.state), ['current', 'pending']);
  assert.equal(failed.etaMs, null);
  assert.equal(failed.etaText, '');
});

test('formatClockTime 输出本地 HH:mm，非法输入返回空串', () => {
  const local = new Date(2026, 11, 25, 9, 5).getTime();
  assert.equal(formatClockTime(local), '09:05');
  assert.equal(formatClockTime(new Date(local).toISOString()), '09:05');
  assert.equal(formatClockTime(null), '');
  assert.equal(formatClockTime(''), '');
  assert.equal(formatClockTime('not-a-date'), '');
});

test('任务复杂程度：按计划工作量、代码量、子智能体数与需求措辞分成四档，并给出判断依据', () => {
  // 纯寒暄、没有任何工作量/代码/委派信号 → 轻量
  const greet = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('user/message', { content: '你好' }, 1),
    ev('step/start', {}, 2),
  ], { now: T0 + 5000 });
  assert.equal(greet.complexity.key, 'light');
  assert.equal(greet.complexity.label, '轻量');
  assert.equal(greet.complexity.multiplier, 0.7);
  assert.deepEqual(greet.complexity.factors, []);

  // 五步计划（工作量 5.4）+ 「重构/迁移/多模块/整套」措辞 → 复杂
  const planned = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('user/message', { content: '请重构并迁移整套登录模块，多模块一起改造' }, 1),
    toolCall(2, 'edit', { file_path: 'login.js', old_string: 'a', new_string: 'b' }),
    ev('todo/write', { todos: [
      { content: '重构登录模块', status: 'in_progress' },
      { content: '迁移会话数据', status: 'pending' },
      { content: '升级权限校验', status: 'pending' },
      { content: '补充回归测试', status: 'pending' },
      { content: '更新接口文档', status: 'pending' },
    ] }, 300),
  ], { now: T0 + 60_000 });
  assert.equal(planned.complexity.key, 'complex');
  assert.equal(planned.complexity.label, '复杂');
  assert.equal(planned.complexity.multiplier, 1.35);
  assert.ok(planned.complexity.factors.some((f) => f.includes('计划 5 步') && f.includes('工作量 5.4 单位')), '应说明计划工作量依据：' + JSON.stringify(planned.complexity.factors));
  assert.ok(planned.complexity.factors.some((f) => f.includes('需求关键词')), '应说明需求措辞依据');

  // 直接评估：大代码量 + 4 个子智能体 + 大计划 + 多个重型措辞 → 重型
  const heavy = assessSummaryComplexity({
    line: { kind: 'plan', totalWeight: 9, nodes: [1, 2, 3, 4] },
    code: { linesAdded: 700, linesRemoved: 20, files: 6 },
    lastUserText: '从零重构并迁移',
  }, { subagentCount: 4 });
  assert.equal(heavy.key, 'heavy');
  assert.equal(heavy.label, '重型');
  assert.equal(heavy.multiplier, 1.75);
  assert.ok(heavy.score >= 5);
  assert.ok(heavy.factors.some((f) => f.includes('委派 4 个子智能体')));
  assert.ok(heavy.factors.some((f) => f.includes('约 720 行')));
});

test('任务复杂度只放大/缩小「无历史粗估」：同样阶段同已用时，复杂任务估得更久、轻量更短', () => {
  const base = {
    state: 'running', phase: 'coding', progressBasis: 'stage', turnNo: 1,
    turnStartedAt: new Date(T0 - 60_000).toISOString(),
  };
  const light = deriveTiming({ ...base, complexity: { key: 'light', label: '轻量', multiplier: 0.7 } }, T0);
  const moderate = deriveTiming({ ...base, complexity: { key: 'moderate', label: '中等', multiplier: 1 } }, T0);
  const heavy = deriveTiming({ ...base, complexity: { key: 'heavy', label: '重型', multiplier: 1.75 } }, T0);
  assert.equal(light.etaMs, Math.round((STAGE_TYPICAL_MS.coding * 0.7 - 60_000) / 5000) * 5000);
  assert.equal(moderate.etaMs, Math.round((STAGE_TYPICAL_MS.coding - 60_000) / 5000) * 5000);
  assert.equal(heavy.etaMs, Math.round((STAGE_TYPICAL_MS.coding * 1.75 - 60_000) / 5000) * 5000);
  assert.ok(light.etaMs < moderate.etaMs && moderate.etaMs < heavy.etaMs);
  assert.match(light.etaBasisLabel, /任务复杂度：轻量/);
  assert.match(heavy.etaBasisLabel, /任务复杂度：重型/);
  assert.doesNotMatch(moderate.etaBasisLabel, /任务复杂度/, '中等倍率 1 不额外标注');
});

test('工程量加权：按待办文字的工程体量给节点定权重（重型 1.6 / 普通 1 / 轻型 0.6），预计完成时刻按权重排', () => {
  const events = [
    ev('turn/start', {}, 0),
    ev('todo/write', { todos: [
      { content: '重构登录模块', status: 'pending' },
      { content: '补测试', status: 'pending' },
      { content: '提交', status: 'pending' },
    ] }, 1000),
  ];
  const now = T0 + 1000;
  const a = summarizeActivity(events, { now });
  assert.equal(a.lineKind, 'plan');
  assert.deepEqual(a.line.weights, [1.6, 0.6, 1]);
  assert.equal(a.line.totalWeight, 3.2);
  const [a1, a2, a3] = a.line.nodes;
  assert.equal(a1.state, 'current');
  assert.equal(a1.etaMs, 336000);
  assert.equal(a2.etaMs, 462000);
  assert.equal(a3.etaMs, 672000);
  assert.equal(a.line.etaMs, 670000);
  assert.equal(a.etaMs, 670000);
  assert.match(a.etaBasisLabel, /权重合计 3\.2/);
  assert.equal(a.line.itemTypicalMs, TODO_ITEM_TYPICAL_MS);
});

test('代码实际进度：写代码工具的行数计入实际产出，已完成节点用「行数/权重」校准，当前节点按已写代码折减剩余时间', () => {
  const lines = (n) => Array.from({ length: n }, (_, i) => 'const v' + i + ' = ' + i + ';').join('\n');
  const events = [
    ev('turn/start', {}, 0),
    ev('todo/write', { todos: [
      { content: '重构模块甲', status: 'in_progress' },
      { content: '重构模块乙', status: 'pending' },
    ] }, 10_000),
    toolCall(20_000, 'write', { file_path: 'src/a.js', content: lines(20) + '\n' }),
    ev('todo/write', { todos: [
      { content: '重构模块甲', status: 'completed' },
      { content: '重构模块乙', status: 'in_progress' },
    ] }, 70_000),
    toolCall(72_000, 'edit', { file_path: 'src/b.js', old_string: 'a\nb', new_string: lines(15) }),
  ];
  const now = T0 + 80_000;
  const a = summarizeActivity(events, { now });
  assert.deepEqual(a.code, { edits: 2, files: 2, linesAdded: 35, linesRemoved: 2 });
  assert.equal(a.lineKind, 'plan');
  assert.deepEqual(a.line.weights, [1.6, 1.6]);
  // 已完成节点甲：用时 60 秒、权重 1.6 → 单位权重 37.5 秒；甲产出 20 行 → 每单位权重 12.5 行
  assert.equal(a.line.itemTypicalMs, 37_500);
  assert.equal(a.line.avgCodePerWeight, 12.5);
  // 当前节点乙：权重 1.6 → 估算应产出 20 行；已产出 edit 的 15+2=17 行 → 完成度 0.85
  // → 剩余 min(按时间算的 50 秒, 60000×0.15=9 秒) = 9 秒
  assert.equal(a.line.currentCodeRatio, 0.85);
  const [nA, nB] = a.line.nodes;
  assert.equal(nA.state, 'done');
  assert.equal(nA.durationMs, 60_000);
  assert.equal(nB.state, 'current');
  assert.equal(nB.etaMs, 9000);
  assert.equal(a.etaMs, 10_000);
  assert.match(a.etaBasisLabel, /按本任务已完成 1 个计划节点的实际用时/);
  assert.match(a.etaBasisLabel, /实际代码产出校准/);
});

test('apply_patch 的代码产出：按 *** Update/Add File 归集文件，+/- 行计入实际改动', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/a.js',
    '@@',
    '-const a = 1',
    '-const b = 2',
    '+const a = 10',
    '+const b = 20',
    '+const c = 30',
    '*** Add File: src/b.js',
    '+export const x = 1',
    '*** End Patch',
  ].join('\n');
  const events = [
    ev('turn/start', {}, 0),
    toolCall(1000, 'apply_patch', { input: patch }),
  ];
  const a = summarizeActivity(events, { now: T0 + 5000 });
  assert.deepEqual(a.code, { edits: 1, files: 2, linesAdded: 4, linesRemoved: 2 });
});

test('待办措辞被改写（整份重写）：按位置沿用原记录的起点、代码归集与完成时刻，仍能按时长+代码校准', () => {
  const lines = (n) => Array.from({ length: n }, (_, i) => 'const v' + i + ' = ' + i + ';').join('\n');
  const events = [
    ev('turn/start', {}, 0),
    ev('todo/write', { todos: [
      { content: '盘点仓库结构', status: 'in_progress' },
      { content: '确定方案', status: 'pending' },
    ] }, 10_000),
    toolCall(30_000, 'write', { file_path: 'src/a.js', content: lines(10) + '\n' }),
    ev('todo/write', { todos: [
      { content: '核对任务号并盘点', status: 'completed' },
      { content: '整理方案结论', status: 'pending' },
    ] }, 1_200_000),
  ];
  const a = summarizeActivity(events, { now: T0 + 1_210_000 });
  assert.equal(a.lineKind, 'plan');
  assert.equal(a.line.nodes.length, 2);
  // 第一条记录：从 10 秒开始到 1200 秒完成，用时 1190 秒；改写后「核对任务号并盘点」权重 1（普通）
  assert.equal(a.line.nodes[0].state, 'done');
  assert.equal(a.line.nodes[0].durationMs, 1_190_000);
  assert.equal(a.line.itemTypicalMs, 1_190_000);
  // 代码归集保留在第一条记录：10 行 / 权重 1 = 10 行每单位权重
  assert.equal(a.line.avgCodePerWeight, 10);
  // 第二个节点在 1200 秒的快照里仍是 pending → 从那一刻起才可能是当前节点，已跑 10 秒
  assert.equal(a.line.nodes[1].state, 'current');
  assert.equal(a.line.nodes[1].etaMs, 1_180_000);
  assert.equal(a.etaMs, 1_180_000);
  assert.match(a.etaBasisLabel, /按本任务已完成 1 个计划节点的实际用时/);
});

test('本轮遥测：token 用量与缓存命中、工具调用/失败/连续失败、步骤、代码改动、轮次历史', () => {
  const patch = ['*** Begin Patch', '*** Update File: src/a.js', '@@', '-const a = 1', '+const a = 10', '+const b = 30', '*** End Patch'].join('\n');
  const events = [
    ev('turn/start', {}, 0),
    ev('user/message', { content: '修一下登录问题' }, 1),
    ev('step/start', {}, 2),
    ev('tool/call', { name: 'ops_bash', callId: 'c1', arguments: JSON.stringify({ command: 'npm test' }) }, 3),
    ev('tool/result', { message: { toolCallId: 'c1', isError: true } }, 4),
    ev('step/start', {}, 5),
    ev('tool/call', { name: 'ops_bash', callId: 'c2', arguments: JSON.stringify({ command: 'npm test' }) }, 6),
    ev('tool/result', { message: { toolCallId: 'c2', isError: true } }, 7),
    ev('assistant/message', {
      usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 4800, cacheWriteTokens: 64 },
      message: { role: 'assistant', content: [{ type: 'text', text: '测试失败两次，我直接改代码。' }] },
    }, 8),
    ev('tool/call', { name: 'apply_patch', callId: 'c3', arguments: JSON.stringify({ input: patch }) }, 9),
    ev('turn/end', { reason: 'completed' }, 20),
  ];
  const a = summarizeActivity(events, { now: T0 + 5000 });
  assert.deepEqual(a.telemetry.tokens, { input: 1200, output: 340, cacheRead: 4800, cacheWrite: 64, context: 6000 });
  assert.equal(a.telemetry.cacheHitRate, 0.8);
  assert.equal(a.telemetry.tools.calls, 3);
  assert.equal(a.telemetry.tools.errors, 2);
  assert.equal(a.telemetry.tools.errorRate, 0.667);
  assert.deepEqual(a.telemetry.tools.repeated, { tool: 'ops_bash', count: 2 });
  assert.equal(a.telemetry.steps, 2);
  assert.deepEqual(a.telemetry.code, { edits: 1, files: 1, linesAdded: 2, linesRemoved: 1 });
  assert.equal(a.turnHistory.length, 1);
  assert.equal(a.turnHistory[0].status, 'completed');
  assert.equal(a.turnHistory[0].tools, 3);
  assert.equal(a.turnHistory[0].errors, 2);
  assert.equal(a.turnHistory[0].tokensIn, 1200);
  assert.equal(a.turnHistory[0].durationMs, 20);
  // 健康：工具连续失败 → danger；有 danger 则 level 为 risk，分数扣 35。
  assert.equal(a.health.level, 'risk');
  assert.equal(a.health.score, 65);
  assert.ok(a.health.signals.some((s) => s.key === 'repeat-failure' && s.tone === 'danger'));
});

test('健康度雷达：无异常为 good，停滞/超出预计/上下文过重分别给出对应信号', () => {
  const clean = summarizeActivity([ev('turn/start', {}, 0), ev('user/message', { content: '开始改造' }, 1)], { now: T0 + 3000 });
  assert.equal(clean.health.level, 'good');
  assert.equal(clean.health.score, 100);
  assert.equal(clean.health.signals.length, 0);

  const stalled = summarizeActivity([ev('turn/start', {}, 0), ev('user/message', { content: '开始改造' }, 1)], { now: T0 + 120_000 });
  assert.equal(stalled.health.level, 'notice');
  assert.ok(stalled.health.signals.some((s) => s.key === 'stalled' && s.tone === 'warn'));
  assert.equal(stalled.health.score, 85);

  const heavy = summarizeActivity([
    ev('turn/start', {}, 0),
    ev('assistant/message', { usage: { inputTokens: 130000, outputTokens: 900, cacheReadTokens: 0 } }, 10),
  ], { now: T0 + 5000 });
  assert.ok(heavy.health.signals.some((s) => s.key === 'context-heavy' && s.tone === 'info'));
  assert.equal(heavy.telemetry.tokens.context, 130000);

  const ended = withTiming(summarizeActivity([ev('turn/start', {}, 0), ev('turn/end', { reason: 'completed' }, 3000)]), T0 + 10_000);
  assert.equal(ended.state, 'ended');
  assert.equal(ended.health.level, 'good');
  assert.equal(ended.health.score, 100);
  assert.equal(ended.etaConfidence, '');
});

test('节奏与 ETA 置信度：最近轮次变快判为 faster，样本数决定置信度', () => {
  const events = [];
  let t = 0;
  for (const dur of [30000, 30000, 30000, 12000]) {
    events.push(ev('turn/start', {}, t));
    events.push(ev('turn/end', { reason: 'completed' }, t + dur));
    t += dur + 1000;
  }
  events.push(ev('turn/start', {}, t));
  events.push(ev('user/message', { content: '再优化一下排版' }, t + 100));
  const a = summarizeActivity(events, { now: t + 4000 });
  assert.equal(a.state, 'running');
  assert.equal(a.pace.samples, 4);
  assert.equal(a.pace.trend, 'faster');
  assert.equal(a.pace.confidence, 'high');
  assert.ok(a.etaMs != null);
  assert.equal(a.etaConfidence, 'high');
  assert.equal(a.turnHistory.length, 5);
  assert.equal(a.turnHistory[3].durationMs, 12000);
});
