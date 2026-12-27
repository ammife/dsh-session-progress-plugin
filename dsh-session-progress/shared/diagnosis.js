/**
 * 会话实况 · 本轮错误诊断（纯函数，零依赖、无 I/O）。
 *
 * 把 DSH 真实事件流里的 turn/end.reason 翻译成人能看懂的「原因 + 结论」：
 *  - error：按 LlmFailure.code（dsh-llm LLM_FAILURE_CODES）归类，带出 status / requestId / providerRetryAfterMs；
 *  - max-tokens：输出达到上限，可继续；
 *  - aborted：区分 用户暂停（user）/ 用户终止（hook + session-progress:terminate）/ 宿主重启（disposed、restart）
 *    / 上级中止（parent）/ 钩子（hook）/ 旧版中断（interrupted、legacy、缺失）。
 * 结论 action：'retry'（临时性错误，重试并继续）、'continue'（继续/新开一轮接着做）、'none'。
 */

/** 与宿主 dsh-session continuation.CONTINUABLE_FAILURES 对齐：这些码可被原生「继续生成」重试。 */
export const CONTINUABLE_FAILURE_CODES = Object.freeze(new Set([
  'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS',
]));

export const TERMINATE_MARKER = 'dsh-session-progress:terminate';

const HTTP_RULES = [
  { test: /^HTTP_401$|^HTTP_403$/, code: 'AUTH' },
  { test: /^HTTP_408$|^HTTP_504$/, code: 'TIMEOUT' },
  { test: /^HTTP_429$/, code: 'RATE_LIMIT' },
  { test: /^HTTP_5\d\d$/, code: 'SERVER' },
  { test: /^HTTP_4\d\d$/, code: 'INVALID_REQUEST' },
];

/** 失败码 → 诊断模板。verdict 由 retryable/action 推导，这里只放标题/原因/结论/是否临时性。 */
const FAILURE_CATALOG = {
  RATE_LIMIT: { category: 'rate-limit', title: '提供方限流', cause: '模型服务返回限流：请求过于频繁或当前额度节奏受限', conclusion: '稍等片刻（或按建议等待时间）后点「重试并继续」；本轮进度不会丢失。', retryable: true },
  QUOTA: { category: 'quota', title: '额度不足', cause: '模型服务账户额度已用尽', conclusion: '到提供方充值或切换可用模型后，点「继续」接着做。', retryable: false },
  ACCOUNT_QUOTA: { category: 'quota', title: '账户额度不足', cause: '模型服务账户额度已用尽', conclusion: '到提供方充值或切换可用模型后，点「继续」接着做。', retryable: false },
  AUTH: { category: 'auth', title: '认证失败', cause: 'API Key 无效、缺失或已过期', conclusion: '到提供方设置检查或更新凭据后，点「继续」接着做。', retryable: false },
  MISSING_CREDENTIAL: { category: 'auth', title: '缺少凭据', cause: '当前提供方没有可用的 API Key / 登录凭据', conclusion: '到提供方设置填写凭据后，点「继续」接着做。', retryable: false },
  NO_CREDENTIAL_STORE: { category: 'auth', title: '凭据存储不可用', cause: '宿主无法读取凭据存储', conclusion: '检查宿主凭据配置后，点「继续」接着做。', retryable: false },
  INVALID_CREDENTIAL: { category: 'auth', title: '凭据无效', cause: '凭据内容不合法或已失效', conclusion: '到提供方设置更新凭据后，点「继续」接着做。', retryable: false },
  ACCOUNT_TOKEN_INVALID: { category: 'auth', title: '登录令牌失效', cause: '账户登录令牌已失效', conclusion: '重新登录提供方账户后，点「继续」接着做。', retryable: false },
  ACCOUNT_SIGN_IN_REQUIRED: { category: 'auth', title: '需要重新登录', cause: '提供方账户需要重新登录', conclusion: '重新登录提供方账户后，点「继续」接着做。', retryable: false },
  CONTEXT_WINDOW_EXCEEDED: { category: 'context', title: '上下文超限', cause: '本轮上下文超过了当前模型的上下文窗口', conclusion: '点「继续」会新开一轮接着做；若仍超限，请压缩会话或换更大上下文的模型。', retryable: false },
  TIMEOUT: { category: 'network', title: '请求超时', cause: '模型或网络在限定时间内没有返回', conclusion: '网络或提供方恢复后点「重试并继续」。', retryable: true },
  TRANSPORT: { category: 'network', title: '网络连接中断', cause: '与模型服务的连接断开', conclusion: '检查网络或代理后点「重试并继续」。', retryable: true },
  SERVER: { category: 'provider', title: '模型服务异常', cause: '提供方服务端返回错误（5xx）', conclusion: '提供方恢复后点「重试并继续」。', retryable: true },
  STREAM_CLOSED: { category: 'provider', title: '流式响应中断', cause: '模型流式输出中途断开', conclusion: '点「重试并继续」重发这一步。', retryable: true },
  EMPTY_RESPONSE: { category: 'provider', title: '模型返回空响应', cause: '模型没有返回任何内容', conclusion: '点「重试并继续」重试这一步。', retryable: true },
  INVALID_TOOL_ARGUMENTS: { category: 'tool', title: '工具参数不合法', cause: '模型生成的工具调用参数无法解析', conclusion: '点「重试并继续」让模型重新生成这一步。', retryable: true },
  MALFORMED_RESPONSE: { category: 'provider', title: '响应格式异常', cause: '模型返回的数据格式无法解析', conclusion: '点「重试并继续」重试这一步。', retryable: true },
  CONTENT_REFUSED: { category: 'refused', title: '内容被拒绝', cause: '模型或提供方拒绝了本次请求内容', conclusion: '调整任务描述后点「继续」或重新下达命令。', retryable: false },
  UNSUPPORTED_CONTENT: { category: 'unsupported', title: '内容类型不支持', cause: '当前模型不支持本次请求中的内容类型', conclusion: '切换模型或调整输入后点「继续」。', retryable: false },
  UNSUPPORTED_OPTION: { category: 'unsupported', title: '请求选项不支持', cause: '当前模型不支持本次请求的选项', conclusion: '到模型设置调整选项后点「继续」。', retryable: false },
  UNSUPPORTED_REASONING_EFFORT: { category: 'unsupported', title: '推理强度不支持', cause: '当前模型不支持所选的推理强度', conclusion: '调整推理强度或切换模型后点「继续」。', retryable: false },
  MODEL_UNSUPPORTED: { category: 'unsupported', title: '模型不可用', cause: '当前模型不被该提供方支持', conclusion: '切换可用模型后点「继续」。', retryable: false },
  UNKNOWN_MODEL: { category: 'unsupported', title: '未知模型', cause: '提供方不认识所选模型', conclusion: '到模型设置重新选择模型后点「继续」。', retryable: false },
  NO_ADAPTER: { category: 'unsupported', title: '没有可用适配器', cause: '当前提供方没有注册模型适配器', conclusion: '检查提供方配置后点「继续」。', retryable: false },
  INVALID_REQUEST: { category: 'request', title: '请求被拒绝', cause: '提供方认为本次请求不合法', conclusion: '检查模型与请求参数后点「继续」。', retryable: false },
  ABORTED: { category: 'interrupted', title: '请求被中止', cause: '请求在完成前被中止', conclusion: '点「继续」接着做上一轮的任务。', retryable: false },
  CLIENT_UPGRADE_REQUIRED: { category: 'unsupported', title: '需要升级客户端', cause: '当前宿主版本过旧，提供方要求升级', conclusion: '升级 DeepSeek Harness 后点「继续」。', retryable: false },
};

const UNKNOWN_FAILURE = { category: 'unknown', title: '未知错误', cause: '宿主没有给出可识别的错误码', conclusion: '点「继续」新开一轮接着做；若反复失败，请把错误码与请求 ID 提供给提供方。', retryable: false };

const INTERRUPT_TEXT = {
  PAUSED_BY_USER: { title: '已暂停', cause: '你点了暂停（或停止生成）：本轮被中止，待发队列保留', conclusion: '点「继续」从断点接着做，无需重新下达命令。' },
  TERMINATED_BY_USER: { title: '已终止', cause: '你点了终止：本轮已中止，待发队列已清空', conclusion: '点「继续」重新启动任务；之前排队的消息不会自动重发。' },
  HOST_RESTARTED: { title: '宿主已重启', cause: 'DSH 宿主或客户端重启，上一轮在运行中被中断', conclusion: '点「继续」接着做上一轮的任务，无需重新下达命令。' },
  INTERRUPTED_BY_PARENT: { title: '被上级会话中止', cause: '上级会话中止了本次执行', conclusion: '回到上级会话查看；确认后可点「继续」接着做。' },
  INTERRUPTED_BY_HOOK: { title: '被钩子中止', cause: '钩子中止了本轮', conclusion: '查看钩子设置后点「继续」接着做。' },
  INTERRUPTED: { title: '本轮被中断', cause: '上一轮没有正常结束（宿主重启、进程退出或连接中断）', conclusion: '点「继续」接着做上一轮的任务，无需重新下达命令。' },
};

function clipText(value, max) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function normalizeFailureCode(raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!code) return '';
  for (const rule of HTTP_RULES) {
    if (rule.test.test(code)) return rule.code;
  }
  return code;
}

/**
 * 构造一条诊断。返回 null 表示「本轮正常结束、无需诊断」。
 * @param {{kind?: string|null, failure?: object|null, abortCause?: object|null, at?: number|string|null}} input
 */
export function buildDiagnosis(input) {
  const kind = input && input.kind ? String(input.kind) : '';
  if (!kind || kind === 'completed' || kind === 'other') return null;
  const at = input && input.at ? (Number.isFinite(Number(input.at)) ? new Date(Number(input.at)).toISOString() : String(input.at)) : null;

  if (kind === 'truncated') {
    return {
      kind: 'truncated', code: 'MAX_TOKENS', category: 'truncated', title: '输出达到上限',
      cause: '本轮输出触达模型的最大输出长度，回答没有写完', message: '', status: null, requestId: '', retryAfterMs: null,
      retryable: false, verdict: '可继续', conclusion: '点「继续」让模型接着输出剩余部分。', action: 'continue', interruptReason: '', at,
    };
  }

  if (kind === 'interrupted') {
    const cause = input && input.abortCause && typeof input.abortCause === 'object' ? input.abortCause : null;
    const ck = cause && cause.kind ? String(cause.kind).toLowerCase() : '';
    const reason = cause && cause.reason ? String(cause.reason) : '';
    let code = 'INTERRUPTED';
    if (ck === 'user') code = 'PAUSED_BY_USER';
    else if (ck === 'hook' && reason.includes(TERMINATE_MARKER)) code = 'TERMINATED_BY_USER';
    else if (ck === 'disposed' || ck === 'restart') code = 'HOST_RESTARTED';
    else if (ck === 'parent') code = 'INTERRUPTED_BY_PARENT';
    else if (ck === 'hook') code = 'INTERRUPTED_BY_HOOK';
    const text = INTERRUPT_TEXT[code] || INTERRUPT_TEXT.INTERRUPTED;
    const extra = code === 'INTERRUPTED_BY_HOOK' && reason ? '（' + clipText(reason, 80) + '）' : '';
    return {
      kind: 'interrupted', code, category: 'interrupted', title: text.title,
      cause: text.cause + extra, message: '', status: null, requestId: '', retryAfterMs: null,
      retryable: false, verdict: '可继续', conclusion: text.conclusion, action: 'continue',
      interruptReason: reason, at,
    };
  }

  if (kind === 'error') {
    const f = input && input.failure && typeof input.failure === 'object' ? input.failure : {};
    const rawCode = String(f.code || '').trim();
    const mapped = normalizeFailureCode(rawCode);
    const tpl = (mapped && FAILURE_CATALOG[mapped]) || UNKNOWN_FAILURE;
    const message = clipText(f.message || '', 300);
    const status = Number.isFinite(Number(f.status)) && f.status != null ? Number(f.status) : null;
    const requestId = f.requestId ? clipText(f.requestId, 120) : '';
    const retryAfterMs = Number.isFinite(Number(f.providerRetryAfterMs)) && f.providerRetryAfterMs != null ? Math.max(0, Number(f.providerRetryAfterMs)) : null;
    let cause = tpl.cause;
    if (mapped === 'INVALID_REQUEST' && status) cause = '提供方认为本次请求不合法（HTTP ' + status + '）';
    else if (tpl === FAILURE_CATALOG.SERVER && status) cause = '提供方服务端返回错误（HTTP ' + status + '）';
    if (!rawCode && message) cause = '宿主没有给出错误码，只返回了错误信息';
    const retryable = !!tpl.retryable;
    const action = 'continue';
    return {
      kind: 'error', code: rawCode || 'UNKNOWN', category: tpl.category, title: tpl.title,
      cause, message, status, requestId, retryAfterMs,
      retryable, verdict: retryable ? '可重试' : (tpl.category === 'unknown' || tpl.category === 'request' ? '可继续' : '需先处理'),
      conclusion: tpl.conclusion, action, interruptReason: '', at,
    };
  }

  return null;
}

/** 持久化日志里「还在 running」但宿主已不在运行：按宿主重启中断处理（不改写事件，只改视图）。 */
export function asRestartInterrupted(activity) {
  if (!activity || activity.state !== 'running') return activity;
  const diagnosis = buildDiagnosis({ kind: 'interrupted', abortCause: { kind: 'restart' }, at: activity.lastActivityAt || null });
  return {
    ...activity,
    state: 'interrupted',
    stateLabel: '已中断',
    endKind: 'interrupted',
    lastTurnEnd: 'interrupted',
    endError: '',
    diagnosis,
    endCode: diagnosis ? diagnosis.code : '',
    turnEndedAt: activity.turnEndedAt || null,
  };
}
