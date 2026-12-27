/**
 * 会话实况 · 从真实会话事件流提炼本轮实况（纯函数，零依赖、无 I/O）。
 *
 * 目的：从真实 DSH 会话的事件流里提炼「这一轮任务此刻到底干到哪了」：
 *  - 状态：进行中 / 本轮结束 / 本轮已交付 / 本轮失败 / 已中断 / 输出截断 / 暂无活动
 *  - 阶段：需求分析 → 方案设计 → 编码实现 → 测试验证 → 代码审查 → 发布交付（软件工程标准生命周期）
 *  - 进度：以「当前这一轮」为口径——
 *      · 本轮有 todo 列表（todo/write 事件）时，按 已完成 + 进行中折算 给出真实完成度；
 *      · 没有 todo 时，按本轮证据所处阶段给粗估（progressBasis='stage'，不伪造精确数字）；
 *      · 本轮正常结束（completed）且没有交付物 → 「本轮结束」；有交付物/提交 → 「本轮已交付」；
 *      · 上一轮的计划/改动/测试证据绝不串进下一轮，历史 flag 不再把人骗成「进行中 90%」。
 *  - 终态显式：completed → ended/delivered；error → failed；aborted/interrupted → interrupted；
 *      max-tokens → truncated。每一种都在 UI 与工具输出里给出「本轮已结束」的明确提示。
 *
 * 本模块只读取 DSH 自己写下的会话事件（消息、工具调用、待办、轮次边界），不依赖任何外部任务系统。
 */

import { buildDiagnosis } from './diagnosis.js';

const SHELL_TOOLS = new Set([
  'ops_bash', 'pwsh', 'bash', 'shell', 'powershell', 'cmd', 'run_command', 'exec', 'terminal_send', 'terminal', 'terminal_open',
]);

const EDIT_TOOLS = /^(write|edit|apply_patch|multi_edit|create_file|delete_file|replace_in_file|str_replace|notebook_edit|ops_write|ops_edit)$/i;
const PLAN_TOOLS = /^(todo_write|todo_read|update_plan|plan|create_plan|task_create|team_task_create|team_task_update|team_task_list|create_goal|update_goal|get_goal)$/i;
const REVIEW_TOOLS = /(review|audit|security|vulnerab)/i;
const RELEASE_TOOLS = /(release|deploy|publish)/i;

const TEST_COMMAND = /\b(?:node\s+--test|npm\s+(?:run\s+)?(?:test|verify|gate:quality|check:redlines)|pnpm\s+(?:run\s+)?(?:test|verify|gate:quality|check:redlines)|yarn\s+(?:test|verify)|pytest|jest|vitest|mocha|go\s+test|cargo\s+test|mvn\s+test|gradle\s+test|test:targeted|verify:green|gate:quality|check:redlines)\b/i;
const COMMIT_COMMAND = /\bgit\b[^\n;]{0,120}\b(?:commit|merge|tag|push)\b/i;
const EDIT_COMMAND = /\b(?:Set-Content|Out-File|Add-Content|New-Item|tee|sed\s+-i|apply_patch|writeFileSync|write_text)\b/i;

/** 证据阶段 → 基础进度（也是下一阶段的起点）。 */
export const LIVE_MILESTONES = [
  { key: 'understanding', label: '需求分析', base: 10, next: 20 },
  { key: 'planning', label: '方案设计', base: 20, next: 40 },
  { key: 'coding', label: '编码实现', base: 40, next: 64 },
  { key: 'testing', label: '测试验证', base: 64, next: 80 },
  { key: 'reviewing', label: '代码审查', base: 80, next: 90 },
  { key: 'delivering', label: '发布交付', base: 90, next: 100 },
];

const PHASE_LABELS = {
  waiting: '待开始',
  understanding: '需求分析中',
  planning: '方案设计中',
  coding: '编码实现中',
  testing: '测试验证中',
  reviewing: '代码审查中',
  delivering: '发布交付中',
  done: '已交付',
};

/**
 * 阶段经验值（毫秒）：只有在「本轮没有待办、本会话也没有可参考的已完成轮次用时」时才兜底使用。
 * 一旦有真实待办完成度或历史轮次用时，就改用真实数据推算。
 */
export const STAGE_TYPICAL_MS = {
  understanding: 3 * 60_000,
  planning: 6 * 60_000,
  coding: 15 * 60_000,
  testing: 10 * 60_000,
  reviewing: 8 * 60_000,
  delivering: 5 * 60_000,
};

// ---------------------------------------------------------------------------
// 任务复杂程度：从计划工作量、实际改动的代码量、委派的子智能体数量，以及需求文本里的
// 重型/轻量信号，给本轮任务分四档（轻量 / 中等 / 复杂 / 重型）。
// 只用于粗估兜底（阶段经验值按档位放大）和界面上的复杂度标签，不参与真实进度百分比。
// ---------------------------------------------------------------------------
export const COMPLEXITY_LEVELS = {
  light: { key: 'light', label: '轻量', multiplier: 0.7 },
  moderate: { key: 'moderate', label: '中等', multiplier: 1 },
  complex: { key: 'complex', label: '复杂', multiplier: 1.35 },
  heavy: { key: 'heavy', label: '重型', multiplier: 1.75 },
};
const COMPLEXITY_HEAVY_WORDS = /(重构|架构|迁移|全新|从零|整套|全套|端到端|系统性|全面|多模块|多智能体|开源|发布|上线|重写|refactor|architect|migrat|rewrite|redesign|overhaul|end-to-end|multi[-\s]?agent|open[-\s]?source)/gi;
const COMPLEXITY_LIGHT_WORDS = /(你好|您好|在吗|谢谢|一句话|简单问|随便聊|\bhi\b|\bhello\b)/i;

/**
 * 评估任务复杂程度。入参是 summarizeActivity 的摘要或等价对象；
 * extra.subagentCount（可选）覆盖摘要里自带的子智能体数量，extra.text 覆盖用于识别的需求文本。
 * 返回 { key, label, multiplier, score, factors }，factors 用来向用户解释「为什么算复杂」。
 */
export function assessSummaryComplexity(summary, extra = {}) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const line = s.line && typeof s.line === 'object' ? s.line : null;
  const planLine = line && line.kind === LINE_KINDS.PLAN ? line : null;
  const totalWeight = Math.max(0, Number(extra.totalWeight != null ? extra.totalWeight : (planLine ? planLine.totalWeight : 0)) || 0);
  const planNodes = planLine && Array.isArray(planLine.nodes) ? planLine.nodes.length : 0;
  const code = s.code && typeof s.code === 'object' ? s.code : {};
  const codeLines = Math.max(0, (Number(code.linesAdded) || 0) + (Number(code.linesRemoved) || 0));
  const codeFiles = Math.max(0, Number(code.files) || 0);
  const subagents = Math.max(0, Number(extra.subagentCount != null ? extra.subagentCount : (s.agentTotal != null ? s.agentTotal : 0)) || 0);
  const text = String(extra.text != null ? extra.text : (s.lastUserText || s.title || ''));
  const factors = [];
  let score = 0;

  if (totalWeight >= 8) { score += 3; factors.push('计划 ' + planNodes + ' 步 · 工作量 ' + totalWeight.toFixed(1) + ' 单位'); }
  else if (totalWeight >= 4) { score += 2; factors.push('计划 ' + planNodes + ' 步 · 工作量 ' + totalWeight.toFixed(1) + ' 单位'); }
  else if (totalWeight >= 2) { score += 1; factors.push('计划 ' + planNodes + ' 步 · 工作量 ' + totalWeight.toFixed(1) + ' 单位'); }

  if (codeLines >= 600) { score += 2; factors.push('已改动约 ' + codeLines + ' 行 · ' + codeFiles + ' 个文件'); }
  else if (codeLines >= 150 || codeFiles >= 5) { score += 1; factors.push('已改动约 ' + codeLines + ' 行 · ' + codeFiles + ' 个文件'); }

  if (subagents >= 3) { score += 2; factors.push('委派 ' + subagents + ' 个子智能体'); }
  else if (subagents >= 1) { score += 1; factors.push('委派 ' + subagents + ' 个子智能体'); }

  const words = [];
  if (text) {
    try {
      const matched = text.match(COMPLEXITY_HEAVY_WORDS) || [];
      for (const w of matched) {
        const low = String(w).toLowerCase();
        if (words.indexOf(low) < 0) words.push(low);
      }
    } catch { /* ignore */ }
  }
  if (words.length >= 2) { score += 2; factors.push('需求关键词：' + words.slice(0, 3).join('、')); }
  else if (words.length === 1) { score += 1; factors.push('需求关键词：' + words[0]); }

  let key = 'light';
  if (score >= 5) key = 'heavy';
  else if (score >= 3) key = 'complex';
  else if (score >= 1) key = 'moderate';
  // 明确是寒暄/一句话小事，且没有任何工作量/代码/委派信号：降为轻量。
  if (key === 'moderate' && words.length <= 1 && totalWeight === 0 && codeLines === 0 && subagents === 0 && COMPLEXITY_LIGHT_WORDS.test(text)) key = 'light';
  const meta = COMPLEXITY_LEVELS[key];
  return { key, label: meta.label, multiplier: meta.multiplier, score, factors };
}

const ETA_HISTORY_SAMPLES = 5;
const ETA_HISTORY_MIN_TURN_MS = 2000;
const ETA_MIN_ELAPSED_MS = 2000;

/**
 * 任务计划里「单个待办节点」的典型用时（毫秒）。
 * 真实数据里常看不到计划项的进行中起点（todo/write 往往只写一次结果），所以没有可校准样本时
 * 用这个中位数级经验值给每个未完成节点排预计完成时刻；观测到本任务的实际节点用时会覆盖它。
 */
export const TODO_ITEM_TYPICAL_MS = 210_000;
const TODO_ITEM_MIN_OBSERVED_MS = 1000;
const TODO_ITEM_SAMPLE_MAX = 5;
const LINE_LABEL_MAX = 24;
const LINE_TITLE_MAX = 80;

/** 把毫秒时长格式化成中文短文本：`2 分 15 秒` / `1 小时 5 分` / `8 秒`。 */
export function formatDurationMs(ms) {
  if (ms == null || !Number.isFinite(Number(ms)) || Number(ms) < 0) return '';
  const sec = Math.round(Number(ms) / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rest = sec % 60;
  if (min < 60) return `${min} 分${rest ? ` ${rest} 秒` : ''}`;
  const hr = Math.floor(min / 60);
  const m = min % 60;
  return `${hr} 小时${m ? ` ${m} 分` : ''}`;
}

/** 把时间格式化成用户本地时钟 `HH:mm`（输入 ISO 字符串或毫秒时间戳；无效返回空串）。 */
export function formatClockTime(input) {
  const ms = typeof input === 'number' ? input : (typeof input === 'string' && input ? Date.parse(input) : NaN);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function etaTextOf(etaMs, overdue) {
  if (etaMs == null) return '';
  if (etaMs <= 0) return overdue ? '已超出估算用时，即将完成' : '即将完成';
  if (etaMs < 60_000) return '预计不到 1 分钟';
  const min = Math.round(etaMs / 60_000);
  if (min < 60) return `预计还需约 ${Math.max(1, min)} 分钟`;
  const hr = Math.floor(min / 60);
  const m = min % 60;
  return `预计还需约 ${hr} 小时${m ? ` ${m} 分钟` : ''}`;
}

/**
 * 进展线类型（每轮按自己的样本长出自己的线）：
 * - plan  ：本轮有任务待办/计划（todo/write 里的待办列表）→ 节点就是任务自己的步骤，逐步带预计完成时刻；
 * - adhoc ：本轮没有待办（无计划任务 / 随机任务 / 临时问答）→ 只有「开始处理 → 完成回复」两点，不按工程阶段命名其进度。
 */
export const LINE_KINDS = { PLAN: 'plan', ADHOC: 'adhoc' };

function lineNode(key, label, title, state) {
  return {
    key,
    label: clip(label, LINE_LABEL_MAX),
    title: clip(title, LINE_TITLE_MAX),
    state,
    etaAt: null,
    etaMs: null,
    finishedAt: null,
    durationMs: null,
  };
}

// ---------------------------------------------------------------------------
// 工程量与代码实际产出
// - 工程量权重：从待办文字里识别工作的体量（重型/普通/轻型），用来给计划节点加权排期，
//   让「重构/实现」类节点比「补测试/查文档」类节点占更长的预计时间；
// - 代码实际产出：从 write / edit / apply_patch 等写代码工具调用的入参里数出新增/改动行数
//   与涉及文件，按节点归集。已完成节点的「用时/权重」和「代码行/权重」用来校准剩余节点估算，
//   当前节点则按「已产出的代码量 / 估算应产出代码量」折减剩余时间。
// 两者都是纯启发式估算，不改变真实进度（真实进度永远来自待办状态与真实证据）。
// ---------------------------------------------------------------------------
const WORKLOAD_HEAVY = /(重构|架构|迁移|设计|开发|实现|新增|接入|联调|集成|搭建|重写|生成|refactor|architect|migrat|implement|develop|rewrite|integrate|redesign|build)/i;
const WORKLOAD_LIGHT = /(验证|测试|检查|审查|文档|说明|调研|阅读|查看|确认|清理|理解|补测试|补单测|test|verify|review|doc|read|confirm|clean)/i;
const WEIGHT_HEAVY = 1.6;
const WEIGHT_NORMAL = 1;
const WEIGHT_LIGHT = 0.6;

/** 单个计划节点的工程量权重：重型 1.6 / 普通 1 / 轻型 0.6。 */
export function todoWorkloadWeight(content) {
  const s = String(content || '');
  if (WORKLOAD_HEAVY.test(s)) return WEIGHT_HEAVY;
  if (WORKLOAD_LIGHT.test(s)) return WEIGHT_LIGHT;
  return WEIGHT_NORMAL;
}

function countTextLines(text) {
  if (typeof text !== 'string' || !text) return 0;
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body ? body.split('\n').length : 0;
}

function patchStats(input) {
  const lines = String(input || '').split('\n');
  const files = new Set();
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    const m = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/.exec(line);
    if (m) { files.add(m[1]); continue; }
    if (/^\*\*\* /.test(line)) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
  }
  return { files: [...files], linesAdded: added, linesRemoved: removed };
}

/** 从写代码工具调用的入参里量出实际代码产出；非写代码工具返回 null。 */
function measureCodeEdit(name, rawArgs) {
  const n = String(name || '');
  if (!EDIT_TOOLS.test(n)) return null;
  const args = parseArgs(rawArgs);
  if (!args || typeof args !== 'object') return null;
  if (/patch/i.test(n)) {
    const input = typeof args.input === 'string' ? args.input
      : typeof args.patch === 'string' ? args.patch
        : typeof args._raw === 'string' ? args._raw : '';
    if (!input) return null;
    const st = patchStats(input);
    if (!st.files.length && !st.linesAdded && !st.linesRemoved) return null;
    return st;
  }
  const file = String(args.file_path || args.path || args.file || args.filename || '').trim();
  if (/^(write|create_file|ops_write)$/i.test(n)) {
    const content = args.content ?? args.text ?? args.data ?? '';
    const lines = countTextLines(typeof content === 'string' ? content : '');
    if (!file && !lines) return null;
    return { files: file ? [file] : [], linesAdded: lines, linesRemoved: 0 };
  }
  const added = countTextLines(typeof args.new_string === 'string' ? args.new_string : (typeof args.content === 'string' ? args.content : ''));
  const removed = countTextLines(typeof args.old_string === 'string' ? args.old_string : '');
  if (!file && !added && !removed) return null;
  return { files: file ? [file] : [], linesAdded: added, linesRemoved: removed };
}

/** 把一次代码产出行数记到「当前进行中的待办节点」上（按节点归集实际代码进度）。 */
function addCodeToTodoRecords(records, lines, t) {
  if (!lines) return;
  let target = null;
  for (const r of records) if (r.active !== false && r.status === 'in_progress' && !r.completedAt) { target = r; break; }
  if (!target) for (const r of records) if (r.active !== false && !r.completedAt && r.startedAt) target = r;
  if (!target) return;
  target.codeLines = (target.codeLines || 0) + lines;
  if (!target.codeFirstAt) target.codeFirstAt = t;
}

/** plan 线：按任务自己的待办列表排预计完成时刻（纯函数）。 */
function buildTodoLine({ todos, records, state, nowMs, turnStartedAt, code }) {
  const running = state === 'running';
  const paused = state === 'paused';
  const recByContent = new Map();
  for (const r of records) if (r.active !== false && !recByContent.has(r.content)) recByContent.set(r.content, r);
  for (const r of records) if (!recByContent.has(r.content)) recByContent.set(r.content, r);
  const weights = todos.map((t) => todoWorkloadWeight(t.content));
  const weightByContent = new Map();
  for (let i = 0; i < todos.length; i++) if (!weightByContent.has(todos[i].content)) weightByContent.set(todos[i].content, weights[i]);
  const totalWeight = Math.round(weights.reduce((a, b) => a + b, 0) * 10) / 10;
  // 校准样本：已完成且观测到实际用时的节点，按「实际用时 / 工程量权重」折算成单位权重用时。
  const observed = [];
  const codeObserved = [];
  for (const r of records) {
    if (r.completedAt && r.startedAt && r.completedAt - r.startedAt >= TODO_ITEM_MIN_OBSERVED_MS) {
      const w = weightByContent.get(r.content) || WEIGHT_NORMAL;
      observed.push((r.completedAt - r.startedAt) / w);
      if ((r.codeLines || 0) > 0) codeObserved.push(r);
    }
  }
  const sample = observed.slice(-TODO_ITEM_SAMPLE_MAX);
  const avgItemMs = sample.length
    ? Math.round(sample.reduce((a, b) => a + b, 0) / sample.length)
    : TODO_ITEM_TYPICAL_MS;
  // 代码产出校准：已完成节点观测到的「改动行数 / 权重」均值。
  let avgCodePerWeight = null;
  if (codeObserved.length) {
    let linesSum = 0;
    let weightSum = 0;
    for (const r of codeObserved.slice(-TODO_ITEM_SAMPLE_MAX)) {
      linesSum += r.codeLines || 0;
      weightSum += weightByContent.get(r.content) || WEIGHT_NORMAL;
    }
    if (weightSum > 0) avgCodePerWeight = linesSum / weightSum;
  }
  let currentCodeRatio = null;
  let remainingWeight = 0;
  const nodes = [];
  let sawCurrent = false;
  let pendingWork = false;
  let cursor = nowMs;
  for (let i = 0; i < todos.length; i++) {
    const t = todos[i];
    const rec = recByContent.get(t.content) || null;
    const weight = weights[i] || WEIGHT_NORMAL;
    let nodeState = t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'current' : 'pending';
    // 没有明确「进行中」时，把第一个未完成节点当作当前节点。
    if (running && nodeState === 'pending' && !sawCurrent) nodeState = 'current';
    if (nodeState === 'current') sawCurrent = true;
    const node = lineNode('todo-' + (i + 1), t.content, t.content, nodeState);
    if (rec && rec.completedAt) {
      node.finishedAt = new Date(rec.completedAt).toISOString();
      node.durationMs = Math.max(0, rec.completedAt - (rec.startedAt || rec.firstAt));
    }
    if (running && nodeState !== 'done') {
      pendingWork = true;
      const expected = avgItemMs * weight;
      if (nodeState === 'current') {
        // 起点：观测到进入进行中的时刻；没观测到 in_progress 时用最近一次「仍是 pending」的快照时刻
        // （从那一刻起它才可能是当前节点），再退到本轮开始时刻——不能拿很久以前第一次见到它 pending 的时刻当起点。
        const startAt = (rec && rec.startedAt) || (rec && rec.pendingAt) || turnStartedAt || nowMs;
        const elapsedInItem = Math.max(0, nowMs - startAt);
        let remain = Math.max(0, expected - elapsedInItem);
        // 代码实际进度：只要本任务已有「完成节点实际产出的代码行/权重」作参照，
        // 就把当前节点已产出的代码量与估算应产出量相比，折减剩余时间（最多折到 10%）。
        const produced = rec ? (rec.codeLines || 0) : 0;
        if (avgCodePerWeight != null && avgCodePerWeight > 0 && produced > 0) {
          const estLines = avgCodePerWeight * weight;
          const codeDone = Math.min(0.9, produced / estLines);
          currentCodeRatio = codeDone;
          remain = Math.min(remain, expected * (1 - codeDone));
        }
        cursor = nowMs + remain;
        remainingWeight += weight;
      } else {
        cursor += expected;
        remainingWeight += weight;
      }
      node.etaMs = Math.max(0, cursor - nowMs);
      node.etaAt = new Date(cursor).toISOString();
    }
    nodes.push(node);
  }
  // 待办跨轮保留：没被真实标记为 completed 的节点绝不自动改成 done，也不会把整轮硬抬到 100%。
  const stale = false;
  const remaining = nodes.filter((n) => n.state !== 'done').length;
  const note = state === 'paused'
    ? `本轮已收口，计划还剩 ${remaining} 项未完成——按待办真实状态保留，下一轮继续推进。`
    : '';
  const etaMs = running
    ? (pendingWork ? Math.max(0, Math.round((cursor - nowMs) / 5000) * 5000) : 0)
    : null;
  const etaAt = running ? new Date(nowMs + etaMs).toISOString() : null;
  return {
    kind: LINE_KINDS.PLAN,
    kindLabel: '按任务计划',
    note,
    stale,
    precision: sample.length ? 'calibrated' : 'typical',
    nodes,
    weights,
    totalWeight,
    remainingWeight: Math.round(remainingWeight * 10) / 10,
    codeLinesAdded: code && Number.isFinite(code.linesAdded) ? code.linesAdded : 0,
    codeLinesRemoved: code && Number.isFinite(code.linesRemoved) ? code.linesRemoved : 0,
    codeFiles: code && Number.isFinite(code.files) ? code.files : 0,
    codeEdits: code && Number.isFinite(code.edits) ? code.edits : 0,
    avgCodePerWeight,
    currentCodeRatio,
    etaMs,
    etaAt,
    etaBasisLabel: sample.length
      ? `按本任务已完成 ${sample.length} 个计划节点的实际用时（单位工程量均值 ${formatDurationMs(avgItemMs)}）结合各节点工程量权重推算每一步结束时间${avgCodePerWeight != null ? '；当前节点已按实际代码产出校准' : ''}`
      : `按任务计划工程量（${todos.length} 项，权重合计 ${totalWeight}）与典型单项基准 ${formatDurationMs(TODO_ITEM_TYPICAL_MS)}（单位权重）推算每一步结束时间（完成后自动校准）${currentCodeRatio != null ? '；当前节点已按实际代码产出校准' : ''}`,
    itemTypicalMs: avgItemMs,
    observedItems: sample.length,
    completedCount: nodes.filter((n) => n.state === 'done').length,
    totalCount: nodes.length,
  };
}

/** adhoc 线：没有待办的无计划任务 → 两点直线，只展示开始处理与实际完成。 */
function buildAdhocLine(state) {
  const finished = state === 'ended' || state === 'delivered';
  const nodes = [
    lineNode('act', '开始处理', '本轮开始处理（没有待办或计划步骤）', state === 'empty' ? 'pending' : finished ? 'done' : 'current'),
    lineNode('done', '完成回复', '本轮结束并给出回复', finished ? 'done' : 'pending'),
  ];
  return {
    kind: LINE_KINDS.ADHOC,
    kindLabel: '无计划任务',
    note: '本轮没有待办或计划步骤：这是无计划任务，不套用工程阶段，只显示实际开始与结束。',
    precision: 'none',
    nodes,
    etaMs: null,
    etaAt: null,
    etaBasisLabel: '',
    completedCount: finished ? 2 : 0,
    totalCount: 2,
  };
}

/**
 * 从实况摘要派生「时间」字段（纯函数）：本轮已用时长 + 预计还需多久 + 依据。
 * - 运行中、本轮有待办/计划（summary.line.kind === 'plan'）：按任务自己的计划逐节点排期，
 *   整轮 ETA 取最后一个节点的预计完成时刻（basis='plan'）；
 * - 否则本轮有待办完成度：按已用时长 × (1 - 完成度) / 完成度 线性外推（basis='todo'）；
 * - 否则有本会话已完成轮次用时：本轮剩余 ≈ 近期平均轮次用时 - 本轮已用时（basis='history'）；
 * - 都没有：按阶段经验值 STAGE_TYPICAL_MS - 本轮已用时 粗估（basis='stage'）；
 * - 已超出预计：etaMs=0、etaOverdue=true，文案为「即将完成」而不是负数。
 * 非运行状态不估 ETA（etaMs=null），只给本轮实际用时。
 */
export function deriveTiming(summary, now = Date.now()) {
  const out = {
    turnElapsedMs: null,
    turnElapsedText: '',
    etaMs: null,
    etaBasis: null,
    etaBasisLabel: '',
    etaAt: null,
    etaOverdue: false,
    etaText: '',
  };
  if (!summary || typeof summary !== 'object') return out;
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const startedAt = summary.turnStartedAt ? Date.parse(summary.turnStartedAt) : NaN;
  const endedAt = summary.turnEndedAt ? Date.parse(summary.turnEndedAt) : NaN;
  const state = summary.state;
  let elapsed = null;
  if (state === 'running' && Number.isFinite(startedAt)) elapsed = Math.max(0, nowMs - startedAt);
  else if (Number.isFinite(startedAt) && Number.isFinite(endedAt)) elapsed = Math.max(0, endedAt - startedAt);
  out.turnElapsedMs = elapsed;
  out.turnElapsedText = elapsed == null ? '' : formatDurationMs(elapsed);
  if (state !== 'running' || !Number.isFinite(startedAt)) return out;

  // 任务复杂程度倍率：只影响没有任何历史轮次可参考时的阶段经验值，以及文案标注。
  const mult = Number(summary.complexity && summary.complexity.multiplier) > 0 ? Number(summary.complexity.multiplier) : 1;
  let etaMs = null;
  let basis = null;
  let overdue = false;
  const percent = Number(summary.percent) || 0;
  const line = summary.line && typeof summary.line === 'object' ? summary.line : null;
  const adhoc = !!(line && line.kind === LINE_KINDS.ADHOC);
  if (line && line.kind === LINE_KINDS.PLAN && (line.etaAt || typeof line.etaMs === 'number')) {
    // 用节点算好的绝对预计完成时刻，withTiming 按当前时间重算也不会过期。
    const lineEnd = line.etaAt ? Date.parse(line.etaAt) : NaN;
    etaMs = Number.isFinite(lineEnd) ? Math.max(0, lineEnd - nowMs) : Math.max(0, Number(line.etaMs) || 0);
    basis = 'plan';
  } else if (summary.progressBasis === 'todo' && Number(summary.todoTotal) > 0 && elapsed >= ETA_MIN_ELAPSED_MS) {
    if (percent >= 100) {
      etaMs = 0;
    } else {
      const ratio = Math.min(0.95, Math.max(0.08, percent / 100));
      etaMs = Math.round((elapsed * (1 - ratio)) / ratio);
    }
    basis = 'todo';
  } else if (summary.recentAvgTurnMs != null && summary.recentAvgTurnMs > 0) {
    const avg = Number(summary.recentAvgTurnMs);
    const remain = avg - elapsed;
    if (remain > 0) etaMs = Math.round(remain);
    else { etaMs = 0; overdue = true; }
    basis = 'history';
  } else if (STAGE_TYPICAL_MS[summary.phase]) {
    // 没有任何历史轮次可参考时，按任务复杂程度放大/缩小阶段经验值。
    const typical = Math.round(STAGE_TYPICAL_MS[summary.phase] * mult);
    const remain = typical - elapsed;
    if (remain > 0) etaMs = Math.round(remain);
    else { etaMs = 0; overdue = true; }
    basis = 'stage';
  }
  if (etaMs != null) {
    // 按 5 秒取整，避免轮询时数字抖动得太碎。
    etaMs = Math.max(0, Math.round(etaMs / 5000) * 5000);
    out.etaMs = etaMs;
    out.etaBasis = basis;
    out.etaOverdue = overdue;
    out.etaAt = new Date(nowMs + etaMs).toISOString();
    out.etaBasisLabel = basis === 'plan'
      ? (line && line.etaBasisLabel ? String(line.etaBasisLabel) : '按任务计划节点推算每一步结束时间')
      : basis === 'todo'
        ? '按本轮待办完成度推算'
        : basis === 'history'
          ? `按本会话最近 ${summary.historyTurns || 0} 轮平均用时 ${formatDurationMs(summary.recentAvgTurnMs)} 推算${adhoc ? '（无计划任务，粗估）' : ''}`
          : `还没有历史轮次用时，按阶段经验值粗估${mult !== 1 && summary.complexity ? '（任务复杂度：' + summary.complexity.label + '）' : ''}${adhoc ? '（无计划任务）' : ''}`;
    out.etaText = etaTextOf(etaMs, overdue);
  }
  return out;
}

/** 把 deriveTiming 的结果合并回摘要（不修改入参）。缓存了旧摘要时用它按当前时间重算 ETA。 */
function etaConfidenceOf(summary, timing) {
  if (!summary || !timing || summary.state !== 'running' || timing.etaMs == null) return '';
  const samples = Number(summary.historyTurns) || 0;
  if (timing.etaBasis === 'plan') return samples >= 2 ? 'high' : 'medium';
  if (timing.etaBasis === 'todo') return 'medium';
  if (timing.etaBasis === 'history') return samples >= 3 ? 'high' : samples >= 1 ? 'medium' : 'low';
  return 'low';
}

/**
 * 健康度雷达：把本轮可观测到的异常信号（工具连续失败、失败率偏高、可能停滞、超出预计、上下文较重、
 * 非正常结束）汇总成 { score, level, signals[] }。只读本轮事件与派生数据，不臆造问题：
 * 没有信号时 level 为 good；signal 的 tone 为 info / warn / danger。
 */
export function assessHealth(summary, now = Date.now()) {
  const signals = [];
  const s = summary && typeof summary === 'object' ? summary : {};
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const running = s.state === 'running';
  const tel = s.telemetry && typeof s.telemetry === 'object' ? s.telemetry : null;
  const tools = tel && tel.tools && typeof tel.tools === 'object' ? tel.tools : null;
  if (tools && tools.repeated) {
    signals.push({ key: 'repeat-failure', tone: 'danger', label: '工具连续失败', detail: `${tools.repeated.tool} 本轮已失败 ${tools.repeated.count} 次` });
  }
  if (running && tools && tools.calls >= 5 && tools.errorRate >= 0.3) {
    signals.push({ key: 'error-rate', tone: 'warn', label: '失败率偏高', detail: `${tools.errors}/${tools.calls} 次工具调用失败` });
  }
  const last = s.lastActivityAt ? Date.parse(s.lastActivityAt) : NaN;
  if (running && Number.isFinite(last) && nowMs - last > 90_000) {
    signals.push({ key: 'stalled', tone: 'warn', label: '可能停滞', detail: `已 ${Math.max(1, Math.round((nowMs - last) / 1000))} 秒没有新进展` });
  }
  if (running && s.etaOverdue) {
    signals.push({ key: 'eta-overdue', tone: 'warn', label: '超出预计', detail: '当前用时已超过预计完成时间' });
  }
  const contextTokens = tel && tel.tokens ? Number(tel.tokens.context) || (Number(tel.tokens.input) || 0) + (Number(tel.tokens.cacheRead) || 0) : 0;
  if (running && contextTokens >= 120000) {
    signals.push({ key: 'context-heavy', tone: 'info', label: '上下文较重', detail: `本轮上下文约 ${Math.round(contextTokens / 1000)}k tokens` });
  }
  if (!running) {
    if (s.state === 'failed') signals.push({ key: 'failed', tone: 'danger', label: '本轮出错', detail: s.endError || '最近一轮异常结束' });
    else if (s.state === 'interrupted') signals.push({ key: 'interrupted', tone: 'warn', label: '本轮被中断', detail: '最近一轮没有正常结束' });
    else if (s.state === 'truncated') signals.push({ key: 'truncated', tone: 'warn', label: '输出被截断', detail: '最近一轮达到输出上限' });
  }
  const penalty = signals.reduce((sum, x) => sum + (x.tone === 'danger' ? 35 : x.tone === 'warn' ? 15 : 5), 0);
  const score = Math.max(0, 100 - penalty);
  const level = signals.some((x) => x.tone === 'danger') ? 'risk' : signals.length ? 'notice' : 'good';
  return { score, level, signals };
}

/** 把 deriveTiming 的结果合并回摘要（不修改入参）。缓存了旧摘要时用它按当前时间重算 ETA。 */
export function withTiming(summary, now = Date.now()) {
  if (!summary || typeof summary !== 'object') return summary;
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const timing = deriveTiming(summary, nowMs);
  const merged = { ...summary, ...timing, etaConfidence: etaConfidenceOf(summary, timing) };
  try {
    merged.health = assessHealth(merged, nowMs);
  } catch {
    merged.health = { score: 100, level: 'good', signals: [] };
  }
  return merged;
}

/** 实况终态与运行态。ended/delivered 都是「本轮已正常结束」，区别只在有没有交付物/提交。 */
export const STATE_LABELS = {
  running: '进行中',
  paused: '待继续',
  stopped: '已暂停',
  terminated: '已终止',
  ended: '本轮结束',
  delivered: '本轮已交付',
  failed: '本轮失败',
  interrupted: '已中断',
  truncated: '输出截断',
  empty: '暂无活动',
};

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  const text = raw.trim();
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : { _raw: text };
  } catch {
    return { _raw: text };
  }
}

function shellCommand(args) {
  if (!args || typeof args !== 'object') return '';
  const c = args.command ?? args.script ?? args.cmd ?? args.input ?? args._raw ?? '';
  return typeof c === 'string' ? c : '';
}

function classifyTool(name, rawArgs, flags) {
  const n = String(name || '');
  if (!n) return;
  const args = parseArgs(rawArgs);
  if (PLAN_TOOLS.test(n)) flags.hasPlan = true;
  if (EDIT_TOOLS.test(n)) flags.hasCode = true;
  if (SHELL_TOOLS.has(n)) {
    const cmd = shellCommand(args).slice(0, 6000);
    if (TEST_COMMAND.test(cmd)) flags.hasTest = true;
    if (COMMIT_COMMAND.test(cmd)) flags.hasRelease = true;
    if (EDIT_COMMAND.test(cmd)) flags.hasCode = true;
    return;
  }
  if (REVIEW_TOOLS.test(n)) flags.hasReview = true;
  if (RELEASE_TOOLS.test(n)) flags.hasRelease = true;
}

function assistantText(data) {
  if (!data || typeof data !== 'object') return '';
  const content = data.message && data.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim());
  }
  return parts.join('\n');
}

function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function userText(data) {
  if (!data || typeof data !== 'object') return '';
  const content = data.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') { if (block.trim()) parts.push(block.trim()); continue; }
      if (block && typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim());
    }
    return parts.join('\n').trim();
  }
  if (typeof data.text === 'string') return data.text.trim();
  return '';
}

function normalizeTodoStatus(status) {
  const v = String(status || '').toLowerCase();
  if (v === 'completed' || v === 'complete' || v === 'done') return 'completed';
  if (v === 'in_progress' || v === 'inprogress' || v === 'doing' || v === 'active' || v === 'running') return 'in_progress';
  if (v === 'cancelled' || v === 'canceled') return 'pending';
  return 'pending';
}


const JUNK_TITLE_RE = /^(?:n\/?h|hi|hello|hey|ok|okay|test|testing|continue|go|yes|no|done|next|嗯+|哦+|好+|好的?|继续|测试|你好|您好|在吗|开始|行|是的|收到|谢谢)$/i;

/**
 * 判断标题是否是「nh / 嗯 / 你好 / 继续 / 测试 / ok」这类不能表达真实意图的占位文本。
 * 真实会话的首句常常是这种噪声，直接拿来当任务名会产生无法辨认的标题。
 */
export function looksJunkTitle(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return true;
  if (s.length < 4) return true;
  if (JUNK_TITLE_RE.test(s)) return true;
  if (/^(.)\1+$/.test(s)) return true;
  if (/^(?:session|会话)[\s:：_-]/i.test(s)) return true;
  if (/^[\[<{(（【]/.test(s)) return true;
  if (/^(?:https?:\/\/|www\.)/i.test(s)) return true;
  return false;
}

/** 从用户消息里提取第一行有效意图文本（去掉系统注入的上下文块）。 */
function cleanPromptForTitle(raw) {
  let s = String(raw || '');
  s = s.replace(/<(system-reminder|environment_context|context|attachment)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/\r/g, '');
  const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
  const first = lines.find((l) => !/^(?:<|\[|\{|#+$)/.test(l)) || '';
  return first.replace(/^[>#\-*\d.\s]+/, '').trim();
}

/**
 * 真实会话名称识别（纯函数）：按可信度从高到低挑选，绝不把占位噪声当标题。
 * 优先级：会话提供方标题 > 目标 objective > 首条有效用户意图 > 会话标题 > 第一条待办。
 */
export function resolveSessionTitle(candidates) {
  const c = candidates && typeof candidates === 'object' ? candidates : {};
  const out = [];
  const add = (source, confidence, value, max) => {
    const t = clip(value, max);
    if (t && !looksJunkTitle(t)) out.push({ title: t, source, confidence });
  };
  if (c.providerTitle) add('provider-title', 'high', c.providerTitle, 80);
  if (c.goal) add('goal', 'high', c.goal, 64);
  if (c.prompt) add('first-prompt', 'medium', cleanPromptForTitle(c.prompt), 56);
  if (c.title) add('session-title', 'medium', c.title, 80);
  if (c.todo) add('first-todo', 'low', c.todo, 44);
  const best = out[0] || { title: '', source: 'none', confidence: 'none' };
  return { displayTitle: best.title, titleOrigin: best.source, titleConfidence: best.confidence, titleCandidates: out };
}

/**
 * 把 turn/end 的 reason（真实宿主是对象 {kind, error?, reason?}，旧测试里也有字符串）归一成终态种类。
 * 返回 { kind: 'completed' | 'error' | 'interrupted' | 'truncated' | 'other', error, failure, abortCause }。
 * failure 保留 LlmFailure 的 code/status/requestId/providerRetryAfterMs（供错误诊断归类）；
 * abortCause 保留 aborted 的 reason.kind/reason（区分用户暂停 / 用户终止 / 宿主重启 / 上级中止）。
 */
export function normalizeTurnEnd(reason) {
  const plain = { failure: null, abortCause: null };
  if (reason == null) return { kind: 'completed', error: '', ...plain };
  if (typeof reason === 'string') {
    const v = reason.trim().toLowerCase();
    if (!v || v === 'completed' || v === 'complete' || v === 'done') return { kind: 'completed', error: '', ...plain };
    if (v === 'error' || v === 'failed') return { kind: 'error', error: '', ...plain };
    if (v === 'max-tokens' || v === 'max_tokens' || v === 'truncated') return { kind: 'truncated', error: '', ...plain };
    if (v === 'aborted' || v === 'interrupted' || v === 'cancelled' || v === 'canceled') return { kind: 'interrupted', error: '', ...plain };
    return { kind: 'other', error: clip(v, 60), ...plain };
  }
  if (typeof reason !== 'object') return { kind: 'completed', error: '', ...plain };
  const kind = String(reason.kind || 'completed').toLowerCase();
  if (kind === 'completed') return { kind: 'completed', error: '', ...plain };
  if (kind === 'error') {
    const e = reason.error && typeof reason.error === 'object' ? reason.error : {};
    const rawStatus = e.status != null ? Number(e.status) : (reason.status != null ? Number(reason.status) : NaN);
    const rawRetry = e.providerRetryAfterMs != null ? Number(e.providerRetryAfterMs) : NaN;
    const failure = {
      code: clip(String(e.code || reason.code || ''), 60),
      message: clip(String(e.message || reason.message || reason.detail || ''), 300),
      status: Number.isFinite(rawStatus) ? rawStatus : null,
      requestId: clip(String(e.requestId || reason.requestId || ''), 120),
      providerRetryAfterMs: Number.isFinite(rawRetry) ? Math.max(0, rawRetry) : null,
    };
    return { kind: 'error', error: clip(e.message || e.code || reason.message || reason.detail || '未知错误', 200), failure, abortCause: null };
  }
  if (kind === 'max-tokens' || kind === 'max_tokens' || kind === 'truncated') return { kind: 'truncated', error: '', ...plain };
  if (kind === 'aborted' || kind === 'interrupted' || kind === 'cancelled' || kind === 'canceled') {
    let abortCause = null;
    const c = reason.reason;
    if (c && typeof c === 'object') {
      abortCause = { kind: clip(String(c.kind || ''), 40), reason: clip(String(c.reason || ''), 160) };
    } else if (typeof c === 'string' && c.trim()) {
      abortCause = { kind: clip(c.trim().toLowerCase(), 40), reason: '' };
    } else if (kind === 'interrupted') {
      abortCause = { kind: 'interrupted', reason: '' };
    }
    return { kind: 'interrupted', error: '', failure: null, abortCause };
  }
  return { kind: 'other', error: clip(kind, 60), ...plain };
}

/**
 * 取到第 turnNo 轮结束为止的事件前缀（第 turnNo+1 轮 turn/start 起截断）。
 * 用来给「第 N 轮结束提示条」算那一轮自己的实况；没有 turn/start 的旧日志原样返回。
 */
export function eventsUpToTurn(events, turnNo) {
  const list = Array.isArray(events) ? events : [];
  const n = Number(turnNo);
  if (!Number.isFinite(n) || n <= 0) return list.slice();
  const out = [];
  let current = 0;
  let started = false;
  for (const ev of list) {
    if (ev && typeof ev === 'object' && ev.type === 'turn/start') {
      started = true;
      const t = Number(ev.data && ev.data.turn);
      current = Number.isFinite(t) && t > 0 ? t : current + 1;
      if (current > n) break;
    }
    out.push(ev);
  }
  return started ? out : list.slice();
}

/** 跟踪本轮待办节点第一次出现/开始/完成的时刻，用来观测「单个节点实际用时」。 */
function syncTodoRecords(records, todos, t) {
  for (const r of records) r.active = false;
  const used = new Set();
  const findFree = (pred) => records.find((r) => !used.has(r) && pred(r)) || null;
  for (let i = 0; i < todos.length; i++) {
    const item = todos[i];
    // 1) 先按内容匹配（同一待办被原样保留 / 状态更新）
    let r = findFree((x) => x.content === item.content);
    // 2) 真实会话里 Agent 常把待办改写措辞（甚至整份重写）：同一位置上尚未完成的旧记录
    //    仍是同一件事，沿用它的起点、代码归集与完成时刻，不丢校准样本。
    if (!r) r = findFree((x) => x.index === i && !x.completedAt);
    if (!r) {
      r = {
        content: item.content,
        status: item.status,
        firstAt: t,
        startedAt: item.status === 'in_progress' ? t : 0,
        pendingAt: item.status === 'pending' ? t : 0,
        completedAt: item.status === 'completed' ? t : 0,
        index: i,
        active: true,
      };
      records.push(r);
    } else {
      if (item.status === 'in_progress' && !r.startedAt) r.startedAt = t;
      if (item.status === 'pending') r.pendingAt = t;
      r.status = item.status;
      r.content = item.content;
      r.index = i;
      if (item.status === 'completed' && !r.completedAt) r.completedAt = t;
      // 被重新打开（completed → pending/in_progress）：作废旧的完成时刻
      if (item.status !== 'completed' && r.completedAt) r.completedAt = 0;
    }
    r.active = true;
    used.add(r);
  }
}

// classifyTool 写的是 hasPlan/hasCode/hasTest/hasReview/hasRelease，这里必须用同一套键名，
// 否则「本轮没有任何证据」时 evidence 各字段是 undefined，JSON 里整个 evidence 变成 {}。
const EMPTY_EVIDENCE = () => ({ hasPlan: false, hasCode: false, hasTest: false, hasReview: false, hasRelease: false });
const emptyTokens = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const TURN_HISTORY_MAX = 10;

/** 从 assistant/message 的 usage 里取 token 数（字段名兼容 snake_case / camelCase）。 */
function tokensFromUsage(data) {
  const out = emptyTokens();
  const u = data && typeof data === 'object'
    ? (data.usage && typeof data.usage === 'object' ? data.usage : (data.message && data.message.usage && typeof data.message.usage === 'object' ? data.message.usage : null))
    : null;
  if (!u) return out;
  const pick = (...keys) => {
    for (const k of keys) {
      const v = Number(u[k]);
      if (Number.isFinite(v) && v > 0) return v;
    }
    return 0;
  };
  out.input = pick('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens');
  out.output = pick('outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens');
  out.cacheRead = pick('cacheReadTokens', 'cache_read_input_tokens', 'cacheReadInputTokens', 'cacheRead');
  out.cacheWrite = pick('cacheWriteTokens', 'cache_creation_input_tokens', 'cacheWriteInputTokens', 'cacheWrite');
  return out;
}

/**
 * 把真实会话事件流折叠成实况摘要。纯函数：同一事件流永远得到同一结果。
 * @param {Array} events DSH SessionEvent[]（只读，不修改）
 */
export function summarizeActivity(events, options = {}) {
  const list = Array.isArray(events) ? events : [];
  const nowArg = options && Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  let lastActivityAt = 0;
  let turns = 0;
  let steps = 0;
  let toolCalls = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let activeTurn = false;
  let currentTurn = 0;
  let turnStartAt = 0;
  let turnEndAt = 0;
  let endKind = null;
  let endError = '';
  let endFailure = null;
  let endAbort = null;
  let turnSteps = 0;
  let turnToolCalls = 0;
  let todos = [];
  let todoRecords = [];

  let turnDeliverables = 0;
  let lastUserText = '';
  let lastAssistantText = '';
  let title = '';
  let titleOriginRaw = '';
  let providerTitle = '';
  let goalObjective = '';
  let firstPrompt = '';
  let planWrites = 0;
  let planUpdatedAt = 0;
  let planAtTurn = 0;
  let flags = EMPTY_EVIDENCE();
  const completedDurations = [];
  let codeEdits = 0;
  let codeLinesAdded = 0;
  let codeLinesRemoved = 0;
  let codeFiles = new Set();
  // 本轮遥测：token、工具失败、历史轮次趋势
  let turnTokens = emptyTokens();
  let turnToolErrors = 0;
  const errorByTool = {};
  let repeatedToolFailure = null;
  const callNames = new Map();
  let turnHistory = [];
  let curTurnRec = null;

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const t = Number(ev.time) || 0;
    if (t > lastActivityAt) lastActivityAt = t;
    const type = ev.type;
    if (type === 'turn/start') {
      const n = Number(ev.data && ev.data.turn);
      turns += 1;
      currentTurn = Number.isFinite(n) && n > 0 ? n : currentTurn + 1;
      activeTurn = true;
      turnStartAt = t;
      turnEndAt = 0;
      endKind = null;
      endError = '';
      endFailure = null;
      endAbort = null;
      turnSteps = 0;
      turnToolCalls = 0;
      todos = [];
      todoRecords = [];

      turnDeliverables = 0;
      lastUserText = '';
      lastAssistantText = '';
      flags = EMPTY_EVIDENCE();
      codeEdits = 0;
      codeLinesAdded = 0;
      codeLinesRemoved = 0;
      codeFiles = new Set();
      turnTokens = emptyTokens();
      turnToolErrors = 0;
      repeatedToolFailure = null;
      for (const key of Object.keys(errorByTool)) delete errorByTool[key];
      curTurnRec = { turn: currentTurn, startAt: t, status: 'running', tools: 0, errors: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, durationMs: null };
      turnHistory.push(curTurnRec);
      if (turnHistory.length > TURN_HISTORY_MAX) turnHistory = turnHistory.slice(-TURN_HISTORY_MAX);
    } else if (type === 'turn/end') {
      const parsed = normalizeTurnEnd(ev.data && ev.data.reason);
      if (parsed.kind === 'completed' && turnStartAt && t - turnStartAt >= ETA_HISTORY_MIN_TURN_MS) {
        completedDurations.push(t - turnStartAt);
      }
      if (curTurnRec) {
        curTurnRec.status = parsed.kind;
        curTurnRec.durationMs = turnStartAt ? Math.max(0, t - turnStartAt) : null;
        curTurnRec = null;
      }
      activeTurn = false;
      turnEndAt = t;
      endKind = parsed.kind;
      endError = parsed.error;
      endFailure = parsed.failure || null;
      endAbort = parsed.abortCause || null;
    } else if (type === 'step/start') {
      steps += 1;
      if (activeTurn) turnSteps += 1;
    } else if (type === 'user/message') {
      userMessages += 1;
      const text = userText(ev.data);
      if (activeTurn && text) lastUserText = text;
      const srcKind = ev.data && ev.data.source && typeof ev.data.source === 'object' ? ev.data.source.kind : '';
      if (!firstPrompt && text && (!srcKind || srcKind === 'user') && !/system-reminder>/i.test(text.slice(0, 200))) {
        const stripped = cleanPromptForTitle(text);
        if (stripped && !looksJunkTitle(stripped)) firstPrompt = stripped;
      }
    } else if (type === 'assistant/message') {
      assistantMessages += 1;
      const text = assistantText(ev.data);
      if (text) lastAssistantText = text;
      if (activeTurn) {
        const u = tokensFromUsage(ev.data);
        turnTokens.input += u.input;
        turnTokens.output += u.output;
        turnTokens.cacheRead += u.cacheRead;
        turnTokens.cacheWrite += u.cacheWrite;
        if (curTurnRec) {
          curTurnRec.tokensIn += u.input;
          curTurnRec.tokensOut += u.output;
          curTurnRec.cacheRead += u.cacheRead;
        }
      }
    } else if (type === 'tool/call') {
      toolCalls += 1;
      if (activeTurn) {
        turnToolCalls += 1;
        if (curTurnRec) curTurnRec.tools += 1;
        const tname = String((ev.data && ev.data.name) || '工具');
        const cid = ev.data && (ev.data.callId != null ? ev.data.callId : (ev.data.id != null ? ev.data.id : ev.data.toolCallId));
        if (cid != null && cid !== '') callNames.set(String(cid), tname);
        classifyTool(ev.data && ev.data.name, ev.data && ev.data.arguments, flags);
        const codeStat = measureCodeEdit(ev.data && ev.data.name, ev.data && ev.data.arguments);
        if (codeStat) {
          codeEdits += 1;
          codeLinesAdded += codeStat.linesAdded;
          codeLinesRemoved += codeStat.linesRemoved;
          for (const f of codeStat.files) codeFiles.add(f);
          addCodeToTodoRecords(todoRecords, codeStat.linesAdded + codeStat.linesRemoved, t);
        }

      }
    } else if (type === 'tool/result') {
      const msg = ev.data && ev.data.message && typeof ev.data.message === 'object' ? ev.data.message : null;
      const isErr = !!(ev.data && ev.data.isError) || !!(msg && msg.isError);
      if (isErr && activeTurn) {
        turnToolErrors += 1;
        if (curTurnRec) curTurnRec.errors += 1;
        const cid = msg && msg.toolCallId != null ? String(msg.toolCallId) : (ev.data && ev.data.toolCallId != null ? String(ev.data.toolCallId) : '');
        const tname = (cid && callNames.get(cid)) || '工具';
        errorByTool[tname] = (errorByTool[tname] || 0) + 1;
        if (errorByTool[tname] >= 2) repeatedToolFailure = { tool: tname, count: errorByTool[tname] };
      }
    } else if (type === 'todo/write') {
      const rawTodos = ev.data && Array.isArray(ev.data.todos) ? ev.data.todos : null;
      if (rawTodos) {
        todos = rawTodos.map((item) => ({
          content: clip(item && (item.content || item.title || item.text), 120),
          status: normalizeTodoStatus(item && item.status),
        })).filter((item) => item.content);
        planWrites += 1;
        planUpdatedAt = t;
        planAtTurn = currentTurn;
        if (todos.length) {
          flags.hasPlan = true;
          syncTodoRecords(todoRecords, todos, t);
        }
      }
    } else if (type === 'deliverables/presented') {
      if (activeTurn) {
        const files = ev.data && ev.data.files;
        turnDeliverables += Array.isArray(files) ? Math.max(1, files.length) : 1;
      }
    } else if (type === 'session/title') {
      const raw = ev.data && ev.data.title;
      if (typeof raw === 'string' && raw.trim()) {
        title = clip(raw, 120);
        titleOriginRaw = ev.data && ev.data.source && typeof ev.data.source.kind === 'string' ? ev.data.source.kind : '';
        if (titleOriginRaw === 'provider' && !providerTitle) providerTitle = title;
      }
    } else if (type === 'goal/change') {
      const op = ev.data && ev.data.operation;
      const obj = ev.data && ev.data.goal && ev.data.goal.objective;
      if ((op === 'create' || !op) && typeof obj === 'string' && obj.trim() && !goalObjective) goalObjective = obj.trim();
    }
  }

  const todoTotal = todos.length;
  const todoDone = todos.filter((x) => x.status === 'completed').length;
  const todoDoing = todos.filter((x) => x.status === 'in_progress').length;
  let todoNow = (todos.find((x) => x.status === 'in_progress') || {}).content || '';
  // 计划完成度：已完成算 1，进行中折算 0.5，待办为 0；进行中的工作有真实进度但不冒充完成。
  const todoRatio = todoTotal ? Math.round(((todoDone + 0.5 * todoDoing) / todoTotal) * 100) : null;

  let state;
  let phase;
  let percent = 0;
  let progressBasis = 'none';
  const anyActivity = turns > 0 || userMessages > 0 || assistantMessages > 0 || toolCalls > 0;

  if (!anyActivity) {
    state = 'empty';
    phase = 'waiting';
  } else {
    if (flags.hasRelease || turnDeliverables > 0) phase = 'delivering';
    else if (flags.hasReview) phase = 'reviewing';
    else if (flags.hasTest) phase = 'testing';
    else if (flags.hasCode) phase = 'coding';
    else if (flags.hasPlan) phase = 'planning';
    else phase = 'understanding';

    if (activeTurn) state = 'running';
    else if (turns === 0) state = 'ended';
    else if (endKind === 'completed') {
      // 本轮正常收口但真实待办还有未完成项：会话进入「待继续」，不冒充整轮 100%。
      if (todoTotal > 0 && todoDone < todoTotal) state = 'paused';
      else state = turnDeliverables > 0 || flags.hasRelease ? 'delivered' : 'ended';
    } else if (endKind === 'error') state = 'failed';
    else if (endKind === 'truncated') state = 'truncated';
    else if (endKind === 'interrupted') {
      const abortKind = endAbort && endAbort.kind ? String(endAbort.kind).toLowerCase() : '';
      if (abortKind === 'user') state = 'stopped';
      else if (abortKind === 'hook' && /dsh-session-progress:terminate/.test(String(endAbort.reason || ''))) state = 'terminated';
      else state = 'interrupted';
    }
    else state = 'ended';

    const stagePct = (LIVE_MILESTONES.find((m) => m.key === phase) || { base: 0 }).base;

    if (state === 'delivered') {
      phase = 'done';
      percent = 100;
      progressBasis = 'final';
    } else if (state === 'running') {
      if (todoRatio != null) { percent = Math.min(99, todoRatio); progressBasis = 'todo'; }
      else { percent = stagePct; progressBasis = 'stage'; }
    } else if (state === 'ended') {
      // 计划全部完成（或本来就没有计划）才算整轮 100%。
      percent = todoRatio != null ? 100 : 100;
      progressBasis = todoRatio != null ? 'todo' : 'final';
    } else if (state === 'paused') {
      // 上轮已收回但计划没做完：按真实状态保留百分比，等高亮下一轮继续。
      percent = todoRatio != null ? todoRatio : 0;
      progressBasis = todoRatio != null ? 'todo' : 'stage';
    } else {
      // failed / interrupted / stopped / terminated / truncated：停在本轮最后可确认的进度，不冒充完成。
      if (todoRatio != null) { percent = Math.min(99, todoRatio); progressBasis = 'todo'; }
      else { percent = Math.min(99, stagePct); progressBasis = 'stage'; }
    }
  }

  const todoStale = false;
  if (!todoNow && (state === 'paused' || state === 'interrupted' || state === 'stopped' || state === 'terminated' || state === 'failed' || state === 'truncated')) {
    todoNow = (todos.find((x) => x.status !== 'completed') || {}).content || '';
  }

  let phaseLabel = PHASE_LABELS[phase] || phase;
  if (state === 'ended') phaseLabel = '已完成';
  if (state === 'paused') phaseLabel = '待继续';
  if (state === 'stopped') phaseLabel = '已暂停';
  if (state === 'terminated') phaseLabel = '已终止';

  // 本轮错误诊断：把 turn/end.reason 翻译成「原因 + 结论 + 可否重试/继续」。正常结束为 null。
  const diagnosis = buildDiagnosis({ kind: endKind, failure: endFailure, abortCause: endAbort, at: turnEndAt || null });

  // 最近 N 个已完成轮次的平均用时（只作 ETA 参考，不参与进度百分比）。
  const recentSample = completedDurations.slice(-ETA_HISTORY_SAMPLES);
  const recentAvgTurnMs = recentSample.length
    ? Math.round(recentSample.reduce((a, b) => a + b, 0) / recentSample.length)
    : null;

  // 进展到哪一阶段：需求分析 → 方案设计 → 编码实现 → 测试验证 → 代码审查 → 发布交付（软件工程标准生命周期），当前阶段高亮。
  const phaseOrder = LIVE_MILESTONES.map((m) => m.key);
  const reachedIdx = state === 'empty'
    ? -1
    : phase === 'done'
      ? phaseOrder.length - 1
      : Math.max(0, phaseOrder.indexOf(phase));
  const stages = LIVE_MILESTONES.map((m, idx) => {
    let stageState = 'pending';
    if (state === 'delivered') stageState = 'done';
    else if (reachedIdx >= 0) stageState = idx < reachedIdx ? 'done' : idx === reachedIdx ? 'current' : 'pending';
    return { key: m.key, label: m.label, state: stageState };
  });

  // 每轮按自己的样本长出自己的进展线：有待办按计划节点，没有待办就是无计划任务的两点线。
  let line;
  try {
    if (todos.length) {
      line = buildTodoLine({
        todos,
        records: todoRecords,
        state,
        nowMs: nowArg,
        turnStartedAt: turnStartAt,
        code: { edits: codeEdits, files: codeFiles.size, linesAdded: codeLinesAdded, linesRemoved: codeLinesRemoved },
      });
    }
    else line = buildAdhocLine(state);
  } catch (err) {
    line = buildAdhocLine(state);
  }

  // ---- 本轮遥测：token / 缓存命中 / 工具失败率 / 步骤 / 代码改动，全部来自本轮真实事件 ----
  const contextTokens = turnTokens.input + turnTokens.cacheRead;
  const cacheHitRate = contextTokens > 0 ? Math.round((turnTokens.cacheRead / contextTokens) * 1000) / 1000 : null;
  const toolErrorRate = turnToolCalls > 0 ? Math.round((turnToolErrors / turnToolCalls) * 1000) / 1000 : 0;
  const telemetry = {
    tokens: { input: turnTokens.input, output: turnTokens.output, cacheRead: turnTokens.cacheRead, cacheWrite: turnTokens.cacheWrite, context: contextTokens },
    cacheHitRate,
    tools: { calls: turnToolCalls, errors: turnToolErrors, errorRate: toolErrorRate, repeated: repeatedToolFailure ? { tool: repeatedToolFailure.tool, count: repeatedToolFailure.count } : null },
    steps: turnSteps,
    code: { edits: codeEdits, files: codeFiles.size, linesAdded: codeLinesAdded, linesRemoved: codeLinesRemoved },
  };

  // ---- 节奏：最近几个已完成轮次的用时趋势（加快 / 放缓 / 平稳）与样本置信度 ----
  const paceSamples = completedDurations.slice(-ETA_HISTORY_SAMPLES);
  const pace = {
    samples: paceSamples.length,
    avgMs: recentAvgTurnMs,
    lastMs: paceSamples.length ? paceSamples[paceSamples.length - 1] : null,
    trend: 'steady',
    confidence: paceSamples.length >= 4 ? 'high' : paceSamples.length >= 2 ? 'medium' : 'low',
  };
  if (paceSamples.length >= 2) {
    const prev = paceSamples.slice(0, -1);
    const prevAvg = prev.reduce((a, b) => a + b, 0) / prev.length;
    const last = paceSamples[paceSamples.length - 1];
    if (last < prevAvg * 0.85) pace.trend = 'faster';
    else if (last > prevAvg * 1.15) pace.trend = 'slower';
  }
  const history = turnHistory.slice(-8).map((r) => ({
    turn: r.turn,
    status: r.status,
    durationMs: r.durationMs,
    tools: r.tools,
    errors: r.errors,
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    cacheRead: r.cacheRead,
  }));

  const resolvedName = resolveSessionTitle({
    providerTitle: providerTitle || (titleOriginRaw === 'provider' ? title : ''),
    goal: goalObjective,
    prompt: firstPrompt,
    title,
    todo: todos.length ? todos[0].content : '',
  });
  const base = {
    state,
    stateLabel: STATE_LABELS[state] || state,
    displayTitle: resolvedName.displayTitle,
    titleOrigin: resolvedName.titleOrigin,
    titleConfidence: resolvedName.titleConfidence,
    titleCandidates: resolvedName.titleCandidates,
    todoRatio,
    planWrites,
    planTurn: planAtTurn,
    planUpdatedAt: planUpdatedAt ? new Date(planUpdatedAt).toISOString() : null,
    phase,
    phaseLabel,
    percent,
    progressBasis,
    phaseIndex: reachedIdx >= 0 ? reachedIdx + 1 : 0,
    phaseCount: phaseOrder.length,
    stages,
    line,
    lineKind: line.kind,
    recentAvgTurnMs,
    historyTurns: recentSample.length,
    code: { edits: codeEdits, files: codeFiles.size, linesAdded: codeLinesAdded, linesRemoved: codeLinesRemoved },
    telemetry,
    pace,
    turnHistory: history,
    lastActivityAt: lastActivityAt ? new Date(lastActivityAt).toISOString() : null,
    turns,
    steps,
    toolCalls,
    userMessages,
    assistantMessages,
    activeSteps: activeTurn ? turnSteps : 0,
    activeToolCalls: activeTurn ? turnToolCalls : 0,
    turnNo: currentTurn,
    turnSteps,
    turnToolCalls,
    turnStartedAt: turnStartAt ? new Date(turnStartAt).toISOString() : null,
    turnEndedAt: turnEndAt ? new Date(turnEndAt).toISOString() : null,
    turnDurationMs: turnStartAt && turnEndAt ? Math.max(0, turnEndAt - turnStartAt) : null,
    endKind: endKind || null,
    lastTurnEnd: endKind || null,
    endError: endError || '',
    endCode: diagnosis ? diagnosis.code : '',
    diagnosis,
    todos,
    todoTotal,
    todoDone,
    todoNow,
    todoStale,
    turnDeliverables,
    lastUserText: clip(lastUserText, 160),
    lastAssistantText: clip(lastAssistantText, 220),
    title,
    evidence: {
      plan: flags.hasPlan,
      code: flags.hasCode,
      test: flags.hasTest,
      review: flags.hasReview,
      release: flags.hasRelease,
    },
  };
  // 复杂程度：放在最后算，才能用到上面汇总好的进展线工作量、代码量与需求文本。
  try { base.complexity = assessSummaryComplexity(base, { text: lastUserText }); } catch { base.complexity = null; }
  return withTiming(base, nowArg);
}
