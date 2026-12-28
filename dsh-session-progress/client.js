/**
 * DSH 会话进度插件 · 客户端界面（DSH 客户端插件 dsh-session-progress-plugin）
 *
 * 两处挂载：
 *  - conversation.chat.turnTail：每轮结束在对话流末尾给出显式提示条（本轮结束 / 已交付 / 出错）；
 *  - conversation.input.dock：对话页输入区上方的独立进度条，读取本插件 /plugins/dsh-session-progress/live
 *    与 /stream 返回的真实会话实况，自适应绘制进展线（按本轮待办计划 / 无计划任务）与预计时间。
 * 完全独立：数据只来自本插件自己的 HTTP 桥和 DSH 会话事件；只读、不写状态、不调用任何其他插件。
 *
 * 纯 JS（无 JSX、无构建），由 DSH 客户端 ModuleLoader 加载。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-progress-plugin',
  factory(require) {
    'use strict'

    var React = require('react')
    var h = React.createElement

    var API_BASE = '/plugins/dsh-session-progress'
    var POLL_MS = 2000

    // -----------------------------------------------------------------------
    // 同一会话的实况快照总线：进度条（dock）每次从 /live 或 /stream 拿到最新实况就广播一次；
    // 轮末提示条（turnTail）订阅它，判断「这一轮之后是否已有新一轮在跑 / 已继续」，
    // 避免点了「重试并继续 / 继续」之后，上面的轮末错误提示条还停在旧状态不更新。
    // -----------------------------------------------------------------------
    var liveBus = new Map()
    var liveSubs = new Map()

    function publishLive(sid, d) {
      if (!sid) return
      var live = d && d.live && typeof d.live === 'object' ? d.live : null
      var snap = {
        sid: sid,
        state: live && typeof live.state === 'string' ? live.state : '',
        turnNo: live && typeof live.turnNo === 'number' ? live.turnNo : null,
        at: Date.now()
      }
      liveBus.set(sid, snap)
      var subs = liveSubs.get(sid)
      if (subs) subs.forEach(function (fn) { try { fn(snap) } catch (e) { /* 单个订阅者失败不影响其它订阅者 */ } })
    }

    function subscribeLive(sid, fn) {
      var set = liveSubs.get(sid)
      if (!set) { set = new Set(); liveSubs.set(sid, set) }
      set.add(fn)
      return function () {
        set.delete(fn)
        if (!set.size) liveSubs.delete(sid)
      }
    }

    function liveSnapshot(sid) {
      return liveBus.get(sid) || null
    }

    // -----------------------------------------------------------------------
    // 工具函数
    // -----------------------------------------------------------------------

    function cx() {
      var out = []
      for (var i = 0; i < arguments.length; i++) if (arguments[i]) out.push(arguments[i])
      return out.join(' ')
    }

    function clampPct(v) {
      var n = Number(v)
      if (!isFinite(n)) return 0
      return Math.max(0, Math.min(100, Math.round(n)))
    }

    function liveTone(state) {
      if (state === 'running') return 'accent'
      if (state === 'delivered' || state === 'done' || state === 'ended' || state === 'idle') return 'ok'
      if (state === 'stopped') return 'warn'
      if (state === 'terminated') return 'muted'
      if (state === 'failed' || state === 'interrupted' || state === 'truncated' || state === 'paused') return 'err'
      return 'muted'
    }

    function liveGlyph(state) {
      if (state === 'running') return '↻'
      if (state === 'delivered' || state === 'done' || state === 'ended' || state === 'idle') return '✓'
      if (state === 'stopped') return 'Ⅱ'
      if (state === 'terminated') return '■'
      if (state === 'failed' || state === 'interrupted' || state === 'paused') return '!'
      if (state === 'truncated') return '…'
      return '·'
    }

    // 进度条左上角的编程代码徽标（</>）：表示这是编码/工程任务的进度；
    // 状态由徽标颜色（accent/ok/err/muted）和旁边状态点的文字表达；轮末提示条仍用 liveGlyph 的 ✓ / !。
    function dockCodeGlyph() {
      return h('svg', { className: 'pd-dock-code-svg', viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M8 8l-4 4 4 4' }),
        h('path', { d: 'M16 8l4 4-4 4' }),
        h('path', { d: 'M13.5 5.5l-3 13' }))
    }

    function liveBad(state) {
      return state === 'failed' || state === 'interrupted' || state === 'truncated' || state === 'paused'
    }

    function liveOk(state) {
      return state === 'delivered' || state === 'done' || state === 'ended' || state === 'idle'
    }

    // 诊断块 / 轮末提示条的配色：暂停是「等待」用琥珀，终止/宿主重启是「可继续的中性态」用灰，失败与异常中断用红。
    function diagTone(state, diag) {
      if (state === 'stopped') return 'warn'
      if (state === 'terminated') return 'mute'
      if (diag && diag.kind === 'interrupted') {
        if (diag.code === 'PAUSED_BY_USER') return 'warn'
        if (diag.code === 'TERMINATED_BY_USER' || diag.code === 'HOST_RESTARTED') return 'mute'
      }
      return 'err'
    }

    function diagVerdictClass(diag) {
      if (diag && diag.retryable) return 'is-retry'
      if (diag && diag.verdict === '需先处理') return 'is-fix'
      return 'is-ok'
    }

    function diagOf(live) {
      return live && typeof live.diagnosis === 'object' && live.diagnosis ? live.diagnosis : null
    }

    // 统一的控制请求：POST /control { sessionId, action }；返回 Promise<{ ok, status, data, networkError }>，从不 reject。
    function postControl(sid, action, extra) {
      var body = { sessionId: sid, action: action }
      if (extra && typeof extra === 'object') {
        for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) body[k] = extra[k]
      }
      return fetch(apiUrl('/control'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body)
      }).then(function (res) {
        return res.json().catch(function () { return null }).then(function (d) {
          return { ok: !!(d && d.ok), status: res.status, data: d, networkError: false }
        })
      }, function () {
        return { ok: false, status: 0, data: null, networkError: true }
      })
    }

    function controlErrorText(r) {
      if (r && r.networkError) return '网络错误：控制请求未送达'
      if (r && r.data && (r.data.message || r.data.code)) return String(r.data.message || r.data.code)
      return '控制请求失败（HTTP ' + (r ? r.status : 0) + '）'
    }

    function liveNormalize(state) {
      // 旧快照兼容：idle/paused/done → ended/interrupted/delivered
      if (state === 'idle') return 'ended'
      if (state === 'paused') return 'interrupted'
      if (state === 'done') return 'delivered'
      return state
    }

    function liveDurationText(ms) {
      if (ms == null || !isFinite(ms) || ms < 0) return ''
      var sec = Math.round(ms / 1000)
      if (sec < 60) return sec + ' 秒'
      var min = Math.floor(sec / 60)
      var rest = sec % 60
      if (min < 60) return min + ' 分' + (rest ? ' ' + rest + ' 秒' : '')
      return Math.floor(min / 60) + ' 小时 ' + (min % 60) + ' 分'
    }

    function apiUrl(path) {
      try {
        var base = (typeof document !== 'undefined' && document.baseURI) || (typeof location !== 'undefined' ? location.href : undefined)
        if (!base) return API_BASE + path
        var u = new URL((API_BASE + path).replace(/^\/+/, ''), base)
        return u.pathname + u.search
      } catch (e) {
        return API_BASE + path
      }
    }
    // -----------------------------------------------------------------------
    // 主题皮肤与偏好设置：存在浏览器 localStorage，读不到时用默认值；只影响进度条自己的 DOM。
    // -----------------------------------------------------------------------
    var PREFS_KEY = 'dsh-session-progress:prefs:v1'
    var THEMES = [
      { key: 'auto', label: '跟随 DSH', swatch: '#64748b', desc: '沿用 DSH 的主色与卡片底色' },
      { key: 'aurora', label: '极光流', swatch: 'linear-gradient(135deg,#22d3ee,#a78bfa 55%,#f472b6)', desc: '动效皮肤 · 玻璃胶囊 + 漂移极光 + 旋转描边' },
      { key: 'matrix', label: '点阵星云', swatch: 'linear-gradient(135deg,#070b16 38%,#84aae8 62%,#b49ce0)', desc: '动效皮肤 · 深靛星空 + 旋转粒子星河 + 柔和星光' },
      { key: 'chrome', label: '液态金属', swatch: 'linear-gradient(135deg,#f8fafc,#94a3b8 40%,#e2e8f0 58%,#38bdf8)', desc: '动效皮肤 · 银色镀铬 + 流动高光 + 虹彩描边' },
      { key: 'eclipse', label: '日蚀', swatch: 'linear-gradient(135deg,#0b0908 0 42%,#d5b37a 42% 60%,#f1e8d8 60%)', desc: '动效皮肤 · 暖曜石 + 低亮日冕 + 古典衬线' },
      { key: 'abyss', label: '深海', swatch: 'linear-gradient(135deg,#071017,#0e3440 45%,#6fb7c0)', desc: '动效皮肤 · 午夜青蓝 + 缓慢焦散 + 浮游光点' },
      { key: 'velvet', label: '夜莓', swatch: 'linear-gradient(135deg,#130b10,#3a1c2a 48%,#d59aa8)', desc: '动效皮肤 · 深梅子酒 + 虚焦柔光 + 时装衬线' },
      { key: 'celadon', label: '青瓷', swatch: 'linear-gradient(135deg,#0a1210,#234037 48%,#8cb8a6)', desc: '动效皮肤 · 墨玉青 + 铜线开片 + 薄雾楷体' },
      { key: 'ink', label: '墨蓝', swatch: '#3b82f6', desc: '深蓝底 + 冰蓝点缀' },
      { key: 'forest', label: '松林', swatch: '#10b981', desc: '墨绿底 + 薄荷绿' },
      { key: 'dusk', label: '暮霞', swatch: '#a855f7', desc: '深紫底 + 霞光紫' }
    ]
    // 六套动效皮肤共用同一套离屏暂停 / 低帧率调度：极光流、点阵星云、日蚀、深海、夜莓、青瓷。
    var CANVAS_SKINS = { aurora: true, matrix: true, eclipse: true, abyss: true, velvet: true, celadon: true }
    var PREF_TOGGLES = [
      { key: 'showEta', label: '预计完成时刻' },
      { key: 'showComplexity', label: '任务复杂度' },
      { key: 'showNodeTimes', label: '节点时间' },
      { key: 'showAgents', label: '子智能体' },
      { key: 'showTelemetry', label: '本轮遥测' },
      { key: 'showHealth', label: '健康信号' },
      { key: 'takeover', label: '接管任务清单' },
      { key: 'takeoverGoal', label: '接管进行中的目标' }
    ]
    var FONT_SIZES = [
      { key: 'sm', label: '小', desc: '插件文字整体更紧凑' },
      { key: 'md', label: '标准', desc: '默认插件字体大小' },
      { key: 'lg', label: '大', desc: '插件文字整体更醒目' }
    ]
    var FONT_WEIGHTS = [
      { key: 'auto', label: '默认', desc: '保留当前主题的字体层级' },
      { key: 'regular', label: '常规', desc: '插件文字统一为 400' },
      { key: 'medium', label: '中等', desc: '插件文字统一为 550' },
      { key: 'bold', label: '加粗', desc: '插件文字统一为 700' }
    ]
    // 当前「可见且启用接管」的进度条实例数；最后一个实例卸载/隐藏时才撤销原生任务清单的隐藏标记。
    var takeoverOwners = 0
    // 同上：当前「可见且启用接管」的目标条实例数；最后一个卸载/隐藏/关闭时长才撤销原生目标条的隐藏标记。
    var goalTakeoverOwners = 0
    var prefListeners = []

    function isThemeKey(key) {
      for (var i = 0; i < THEMES.length; i++) if (THEMES[i].key === key) return true
      return false
    }

    function isFontOption(list, key) {
      for (var i = 0; i < list.length; i++) if (list[i].key === key) return true
      return false
    }

    function loadPrefs() {
      var out = { theme: 'auto', fontSize: 'md', fontWeight: 'auto', showEta: true, showComplexity: true, showNodeTimes: true, showAgents: true, showTelemetry: true, showHealth: true, takeover: true, takeoverGoal: true, collapsed: false }
      try {
        var raw = window.localStorage.getItem(PREFS_KEY)
        if (!raw) return out
        var p = JSON.parse(raw)
        if (p && typeof p === 'object') {
          if (isThemeKey(p.theme)) out.theme = p.theme
          // v0.6.4 的进度数字偏好迁移为全插件字体偏好。
          var fontSize = p.fontSize == null ? p.pctSize : p.fontSize
          var fontWeight = p.fontWeight == null ? p.pctWeight : p.fontWeight
          if (isFontOption(FONT_SIZES, fontSize)) out.fontSize = fontSize
          if (isFontOption(FONT_WEIGHTS, fontWeight)) out.fontWeight = fontWeight
          for (var i = 0; i < PREF_TOGGLES.length; i++) {
            var k = PREF_TOGGLES[i].key
            if (typeof p[k] === 'boolean') out[k] = p[k]
          }
          if (typeof p.collapsed === 'boolean') out.collapsed = p.collapsed
        }
      } catch (e) { /* localStorage 不可用时用默认值 */ }
      return out
    }

    function savePrefs(prefs) {
      try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch (e) { /* ignore */ }
      var snapshot = prefs
      var notify = function () {
        for (var i = 0; i < prefListeners.length; i++) {
          try { prefListeners[i](snapshot) } catch (e) { /* ignore */ }
        }
      }
      if (typeof queueMicrotask === 'function') queueMicrotask(notify)
      else setTimeout(notify, 0)
    }

    // -----------------------------------------------------------------------
    // 样式（只包含本插件两个挂载点的类名，均为 pd-turn-end* / pd-dock* 前缀）
    // -----------------------------------------------------------------------

    var CSS = `/* ==========================================================================
   DSH 会话进度插件 · 视觉系统 v2（克制 · 清晰 · 有层次的工作台仪表）
   约束：所有变量与选择器都限定在 .pd-dock / .pd-turn-end 自己的子树内，不触碰宿主任何全局样式。
   默认 auto 完全跟随 DSH 主题变量；专有皮肤只在 [data-pd-theme] 上局部覆盖 tokens。
   ========================================================================== */

/* ---------- 字体与比例：复用 DSH 的字体族和内容字号，再把插件内部字号换算成相对比例 ----------
   只读取宿主公开的 CSS 变量，不写 body / html 的字体，也不影响宿主其它界面。
   宿主字号 10–22px（默认 14）映射到 12–18px 的排版基准，避免极小或极大时插件结构失控。 */
.pd-dock,.pd-turn-end{
  --pd-font-sans:var(--dsw-font-family,var(--dsh-font-family-text,inherit));
  --pd-font-code:var(--ds-font-family-code,var(--dsh-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace));
  --pd-font-scale:1;
  --pd-font-base-host:clamp(12px,var(--dsh-content-font-size,14px),18px);
  --pd-font-base:var(--pd-font-base-host);
  --pd-fs-tiny:calc(clamp(8px,calc(var(--pd-font-base) * .643),12px) * var(--pd-font-scale,1));
  --pd-fs-2xs:calc(clamp(9px,calc(var(--pd-font-base) * .75),13px) * var(--pd-font-scale,1));
  /* 语境副标签：复杂度用 UI 无衬线标尺，默认 14px → 11.2px，主题不覆盖字体。 */
  --pd-fs-label:calc(clamp(9.6px,calc(var(--pd-font-base-host) * .8),14px) * var(--pd-font-scale,1));
  --pd-fs-xs:calc(clamp(9px,calc(var(--pd-font-base) * .786),14px) * var(--pd-font-scale,1));
  --pd-fs-sm:calc(clamp(10px,calc(var(--pd-font-base) * .821),14px) * var(--pd-font-scale,1));
  --pd-fs-base-sm:calc(clamp(10px,calc(var(--pd-font-base) * .857),15px) * var(--pd-font-scale,1));
  --pd-fs-base:calc(clamp(10px,calc(var(--pd-font-base) * .893),15px) * var(--pd-font-scale,1));
  --pd-fs-md:calc(clamp(11px,calc(var(--pd-font-base) * .929),16px) * var(--pd-font-scale,1));
  --pd-fs-lg:calc(clamp(11px,calc(var(--pd-font-base) * .964),17px) * var(--pd-font-scale,1));
  --pd-fs-title:calc(clamp(12px,calc(var(--pd-font-base) * 1),17px) * var(--pd-font-scale,1));
  --pd-fs-title-lg:calc(clamp(12px,calc(var(--pd-font-base) * 1.036),19px) * var(--pd-font-scale,1));
  --pd-fs-display:calc(clamp(13px,calc(var(--pd-font-base) * 1.107),19px) * var(--pd-font-scale,1));
  /* 百分比只做克制的层级提升：v0.6.7 再收小约 14–16%，默认 14px 基准下基础 12.5px、极光/日蚀/深海/夜莓/青瓷 15.5px、点阵星云 15px、液态金属 16.5px，并随全插件字号整体缩放。 */
  --pd-fs-pct:calc(clamp(11px,calc(var(--pd-font-base) * .893),16px) * var(--pd-font-scale,1));
  --pd-fs-pct-aurora:calc(clamp(12px,calc(var(--pd-font-base) * 1.107),20px) * var(--pd-font-scale,1));
  --pd-fs-pct-matrix:calc(clamp(12px,calc(var(--pd-font-base) * 1.071),19px) * var(--pd-font-scale,1));
  --pd-fs-pct-chrome:calc(clamp(13px,calc(var(--pd-font-base) * 1.179),21px) * var(--pd-font-scale,1));
  --pd-control:clamp(22px,calc(var(--pd-font-base) * 1.714),30px);
  --pd-control-sm:clamp(24px,calc(var(--pd-font-base) * 1.857),32px);
  --pd-dot:clamp(15px,calc(var(--pd-font-base) * 1.143),20px);
  --pd-swatch:clamp(10px,calc(var(--pd-font-base) * .786),14px);
  --pd-thumb:clamp(12px,calc(var(--pd-font-base) * 1.071),18px);
  --pd-check:clamp(12px,calc(var(--pd-font-base) * .929),16px);
  --pd-bar-py:clamp(7px,calc(var(--pd-font-base) * .786),12px);
  --pd-bar-px:clamp(10px,calc(var(--pd-font-base) * 1),15px);
  --pd-bar-radius:clamp(10px,calc(var(--pd-font-base) * 1),16px);
  --pd-radius-md:clamp(8px,calc(var(--pd-font-base) * .714),13px);
  --pd-gap:clamp(5px,calc(var(--pd-font-base) * .429),8px);
  --pd-gap-x:clamp(7px,calc(var(--pd-font-base) * .714),11px);
  --pd-block-gap:clamp(6px,calc(var(--pd-font-base) * .643),10px);
}

.pd-dock[data-pd-font-size="sm"],.pd-turn-end[data-pd-font-size="sm"]{--pd-font-scale:.9}
.pd-dock[data-pd-font-size="md"],.pd-turn-end[data-pd-font-size="md"]{--pd-font-scale:1}
.pd-dock[data-pd-font-size="lg"],.pd-turn-end[data-pd-font-size="lg"]{--pd-font-scale:1.12}
.pd-dock[data-pd-font-weight="regular"],.pd-turn-end[data-pd-font-weight="regular"]{--pd-font-weight-fixed:400}
.pd-dock[data-pd-font-weight="medium"],.pd-turn-end[data-pd-font-weight="medium"]{--pd-font-weight-fixed:550}
.pd-dock[data-pd-font-weight="bold"],.pd-turn-end[data-pd-font-weight="bold"]{--pd-font-weight-fixed:700}
.pd-dock[data-pd-font-weight="regular"] *,
.pd-dock[data-pd-font-weight="medium"] *,
.pd-dock[data-pd-font-weight="bold"] *,
.pd-turn-end[data-pd-font-weight="regular"] *,
.pd-turn-end[data-pd-font-weight="medium"] *,
.pd-turn-end[data-pd-font-weight="bold"] *{font-weight:var(--pd-font-weight-fixed)!important}

/* ---------- 对话流里的「本轮结束」提示条（turnTail）：一条安静的收尾注脚 ---------- */
.pd-turn-end{--pd-ok:var(--dsw-alias-state-success-primary,#16a34a);--pd-err:var(--dsw-alias-state-error-primary,#dc2626);--pd-warn:var(--dsw-alias-state-warn-primary,#f59e0b);--pd-text:var(--dsw-alias-label-primary,#111827);--pd-text-2:var(--dsw-alias-label-secondary,#4b5563);--pd-text-3:var(--dsw-alias-label-tertiary,#6b7280);--pd-line:var(--dsw-alias-border-l2,rgba(120,120,120,.18));display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;margin:14px 0 4px;padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--pd-ok) 24%,transparent);background:color-mix(in srgb,var(--pd-ok) 5%,transparent);font-family:var(--pd-font-sans);font-size:var(--pd-fs-base-sm);line-height:1.5;color:var(--pd-text-2)}
.pd-turn-end-bad{border-color:color-mix(in srgb,var(--pd-err) 30%,transparent);background:color-mix(in srgb,var(--pd-err) 6%,transparent)}
.pd-turn-end-hold{border-color:color-mix(in srgb,var(--pd-warn) 36%,transparent);background:color-mix(in srgb,var(--pd-warn) 7%,transparent)}
.pd-turn-end-mute{border-color:var(--pd-line);background:transparent}
.pd-turn-end-glyph{display:inline-flex;align-items:center;justify-content:center;width:var(--pd-dot);height:var(--pd-dot);border-radius:50%;flex:none;font-size:var(--pd-fs-2xs);font-weight:700;color:#fff;background:var(--pd-ok)}
.pd-turn-end-bad .pd-turn-end-glyph{background:var(--pd-err)}
.pd-turn-end-hold .pd-turn-end-glyph{background:var(--pd-warn)}
.pd-turn-end-mute .pd-turn-end-glyph{background:var(--pd-text-3)}
.pd-turn-end-title{font-weight:600;letter-spacing:.01em;color:var(--pd-text)}
.pd-turn-end-sep{color:var(--pd-text-3);font-variant-numeric:tabular-nums}
.pd-turn-end-hint{margin-left:auto;color:var(--pd-text-3);font-size:var(--pd-fs-sm)}
.pd-turn-end-code{flex:none;font-family:var(--pd-font-code);font-size:var(--pd-fs-2xs);font-weight:700;letter-spacing:.02em;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--pd-err) 13%,transparent);color:var(--pd-err);white-space:nowrap}
.pd-turn-end-hold .pd-turn-end-code{background:color-mix(in srgb,var(--pd-warn) 16%,transparent);color:var(--pd-warn)}
.pd-turn-end-mute .pd-turn-end-code{background:color-mix(in srgb,var(--pd-text-3) 16%,transparent);color:var(--pd-text-2)}
.pd-turn-end-concl{flex:1 1 100%;min-width:0;font-size:var(--pd-fs-sm);line-height:1.55;color:var(--pd-text-2);overflow-wrap:anywhere}
.pd-turn-end-btn{flex:none;display:inline-flex;align-items:center;height:var(--pd-control);padding:0 var(--pd-bar-px);border-radius:var(--pd-radius-md);border:1px solid color-mix(in srgb,var(--pd-text-2) 46%,transparent);background:transparent;color:var(--pd-text);font:inherit;font-size:var(--pd-fs-sm);font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;transition:background .2s ease,border-color .2s ease}
.pd-turn-end-btn:hover{background:color-mix(in srgb,var(--pd-ok) 10%,transparent);border-color:color-mix(in srgb,var(--pd-ok) 52%,transparent)}
.pd-turn-end-btn:disabled{opacity:.55;cursor:default}
.pd-turn-end-err{flex:1 1 100%;min-width:0;font-size:var(--pd-fs-xs);line-height:1.5;color:var(--pd-err);overflow-wrap:anywhere}

/* ---------- 对话页输入区上方的进度条（conversation.input.dock） ---------- */
.pd-dock{
  --pd-accent: var(--dsw-alias-state-business-primary, #4c8ef7);
  --pd-ok: var(--dsw-alias-state-success-primary, #22c55e);
  --pd-warn: var(--dsw-alias-state-warn-primary, #f59e0b);
  --pd-err: var(--dsw-alias-state-error-primary, #ef4444);
  --pd-card: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, #ffffff));
  --pd-text: var(--dsw-alias-label-primary, #111827);
  --pd-text-2: var(--dsw-alias-label-secondary, #4b5563);
  --pd-text-3: var(--dsw-alias-label-tertiary, #6b7280);
  --pd-line: var(--dsw-alias-border-l2, rgba(120,120,120,.18));
  --pd-surface: var(--dsw-specific-menu, var(--pd-card));
  --pd-soft: color-mix(in srgb, var(--pd-text) 4.5%, transparent);
  --pd-soft-strong: color-mix(in srgb, var(--pd-text) 8%, transparent);
  --pd-pulse: var(--pd-accent);
  --pd-pct-weight-default: 650;
  --pd-pct-weight: var(--pd-pct-weight-default);
  font-family:var(--pd-font-sans);
  font-kerning:normal;
  text-rendering:optimizeLegibility;
  box-sizing:border-box;
  width:calc(100% - 2 * var(--dsh-composer-side-clearance, 16px));
  max-width:var(--dsh-composer-card-max-width, 912px);
  margin:0 auto;
  container-type:inline-size;
  animation:pd-dock-rise .26s cubic-bezier(.22,1,.36,1) both;
}
.pd-dock-bar{
  position:relative;box-sizing:border-box;width:100%;
  max-width:none;
  margin:0 auto;padding:var(--pd-bar-py) var(--pd-bar-px);
  border-radius:var(--pd-bar-radius);
  border:1px solid color-mix(in srgb, var(--pd-line) 92%, transparent);
  background:var(--pd-bar-bg, var(--pd-surface, var(--pd-card)));
  box-shadow:var(--pd-bar-shadow, 0 1px 2px rgba(0,0,0,.04), 0 12px 32px -22px rgba(0,0,0,.42));
  -webkit-backdrop-filter:var(--dsw-menu-backdrop-filter, none);backdrop-filter:var(--dsw-menu-backdrop-filter, none);
  color:var(--pd-text);font-size:var(--pd-fs-md);line-height:1.45;
}
@keyframes pd-dock-rise{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
@keyframes pd-dock-pop{0%{transform:scale(.72);opacity:.4}62%{transform:scale(1.06);opacity:1}100%{transform:scale(1)}}
@keyframes pd-dock-pulse{0%{box-shadow:0 0 0 0 color-mix(in srgb, var(--pd-pulse) 46%, transparent)}70%{box-shadow:0 0 0 5px color-mix(in srgb, var(--pd-pulse) 0%, transparent)}100%{box-shadow:0 0 0 0 color-mix(in srgb, var(--pd-pulse) 0%, transparent)}}
@keyframes pd-dock-shimmer{0%{transform:translateX(-100%)}55%,100%{transform:translateX(100%)}}
.pd-dock.is-ok{--pd-pulse:var(--pd-ok)}
.pd-dock.is-err{--pd-pulse:var(--pd-err)}

/* 顶栏：左边是「是谁 + 什么性质」，右边是「现在怎样 + 数字 + 操作」。信息用留白与发丝线分层，不再堆胶囊。 */
.pd-dock-top{display:flex;flex-wrap:wrap;align-items:center;gap:var(--pd-gap) var(--pd-gap-x);min-width:0}
.pd-dock-summary{flex:0 1 auto;display:inline-flex;align-items:center;gap:8px;min-width:0;max-width:100%;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.pd-dock-summary:hover .pd-dock-title{color:var(--pd-accent)}
.pd-dock-glyph{display:inline-flex;flex:none;align-items:center;justify-content:center;width:var(--pd-control);height:var(--pd-control);border-radius:var(--pd-radius-md);font-size:var(--pd-fs-base-sm);font-weight:800;line-height:1;color:#fff;background:var(--pd-text-3)}
.pd-dock-code-svg{display:block}
.pd-dock-glyph.is-accent{background:var(--pd-accent)}
.pd-dock-glyph.is-ok{background:var(--pd-ok);animation:pd-dock-pop .42s cubic-bezier(.34,1.56,.64,1) both}
.pd-dock-glyph.is-err{background:var(--pd-err)}
.pd-dock-glyph.is-muted{background:var(--pd-text-3)}
.pd-dock-title{flex:0 1 auto;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--pd-fs-title);font-weight:600;letter-spacing:.01em;line-height:1.3;color:var(--pd-text);transition:color .2s ease}
/* 任务复杂度是顶栏唯一的语境副标签：UI 无衬线、字号、字重与字距固定，主题不覆盖字体。 */
.pd-dock-complexity{flex:none;display:inline-flex;align-items:center;gap:3px;font-family:var(--pd-font-sans);font-style:normal;font-size:var(--pd-fs-label);font-weight:500;line-height:1.5;letter-spacing:.04em;padding:1px 0;border:0;border-radius:0;color:var(--pd-text-3);background:transparent;white-space:nowrap}
.pd-dock-complexity.is-complex{color:var(--pd-accent)}
.pd-dock-complexity.is-heavy{color:var(--pd-warn)}
.pd-dock-meta{margin-left:auto;flex:0 1 auto;display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:3px var(--pd-gap-x);font-size:var(--pd-fs-base-sm);color:var(--pd-text-3);white-space:nowrap;font-variant-numeric:tabular-nums;min-width:0;max-width:100%}
.pd-dock-actions{display:inline-flex;align-items:center;gap:3px;flex:none}
.pd-dock-state{display:inline-flex;align-items:center;gap:6px;font-weight:600;color:var(--pd-text-2)}
.pd-dock-state::before{content:'';width:6px;height:6px;border-radius:50%;flex:none;background:currentColor}
.pd-dock-state.is-ok{color:var(--pd-ok)}
.pd-dock-state.is-err{color:var(--pd-err)}
.pd-dock-state.is-accent{color:var(--pd-accent)}
.pd-dock-state.is-accent::before{animation:pd-dock-pulse 1.8s ease-out infinite}
.pd-dock-details{color:var(--pd-text-3)}
/* 预计时间与百分比是运行中的焦点信息：用强调色与字重体现，而不是再加一层底色 */
.pd-dock-eta{display:inline-flex;align-items:center;font-size:var(--pd-fs-sm);font-weight:500;color:var(--pd-text-3);padding:0;border:0;border-radius:0;background:transparent;font-variant-numeric:tabular-nums;white-space:nowrap}
.pd-dock.is-running .pd-dock-eta{color:var(--pd-accent)}
.pd-dock-pct{min-width:2.75em;text-align:right;font-weight:var(--pd-pct-weight);font-size:var(--pd-fs-pct);letter-spacing:-.03em;color:var(--pd-text);font-variant-numeric:tabular-nums lining-nums}
.pd-dock-gear{flex:none;display:inline-flex;align-items:center;justify-content:center;width:var(--pd-control);height:var(--pd-control);padding:0;border-radius:var(--pd-radius-md);border:1px solid transparent;background:transparent;color:var(--pd-text-3);font:inherit;font-size:var(--pd-fs-lg);line-height:1;cursor:pointer;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-gear:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-gear[aria-expanded="true"]{color:var(--pd-accent);border-color:color-mix(in srgb,var(--pd-accent) 34%,transparent);background:color-mix(in srgb,var(--pd-accent) 10%,transparent)}
.pd-dock-collapse{flex:none;display:inline-flex;align-items:center;justify-content:center;width:var(--pd-control);height:var(--pd-control);padding:0;border-radius:var(--pd-radius-md);border:1px solid transparent;background:transparent;color:var(--pd-text-3);cursor:pointer;transition:color .2s ease,background .2s ease}
.pd-dock-collapse:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-collapse svg{display:block;transition:transform .2s ease}
.pd-dock.is-collapsed .pd-dock-collapse svg{transform:rotate(180deg)}
.pd-dock.is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 3px) var(--pd-bar-px)}
.pd-dock.is-collapsed .pd-dock-title{font-size:var(--pd-fs-md)}
.pd-dock-summary:focus-visible,.pd-dock-collapse:focus-visible,.pd-dock-gear:focus-visible,.pd-dock-theme:focus-visible,.pd-dock-toggle:focus-visible,.pd-dock-moretasks:focus-visible{outline:2px solid var(--pd-accent);outline-offset:1px}

/* 进度轨：一条干净的发丝线，没有条纹、扫光与内阴影 */
.pd-dock-track{position:relative;height:4px;margin-top:11px;border-radius:999px;overflow:hidden;background:color-mix(in srgb, var(--pd-text) 9%, transparent)}
.pd-dock-fill{position:absolute;top:0;bottom:0;left:0;min-width:6px;border-radius:999px;background:linear-gradient(90deg, color-mix(in srgb, var(--pd-accent) 76%, transparent), var(--pd-accent));transition:width .6s cubic-bezier(.22,1,.36,1), background .3s ease}
.pd-dock.is-ok .pd-dock-fill{background:linear-gradient(90deg, color-mix(in srgb, var(--pd-ok) 76%, transparent), var(--pd-ok))}
.pd-dock.is-err .pd-dock-fill{background:linear-gradient(90deg, color-mix(in srgb, var(--pd-err) 76%, transparent), var(--pd-err))}
.pd-dock.is-muted .pd-dock-fill{background:linear-gradient(90deg, color-mix(in srgb, var(--pd-text-3) 66%, transparent), var(--pd-text-3))}

/* ---------- 进展线（无计划 adhoc → 横向时间线） ---------- */
.pd-dock-foot{display:flex;flex-wrap:wrap;align-items:center;gap:5px 10px;margin-top:9px;min-width:0}
.pd-dock-stages{display:flex;flex-wrap:wrap;align-items:center;gap:6px;flex:1 1 auto;min-width:0;overflow:visible}
.pd-dock-stage{position:relative;display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:280px;font-size:var(--pd-fs-base-sm);font-weight:500;line-height:1.2;color:var(--pd-text-3);white-space:nowrap;transition:color .3s ease}
.pd-dock-stages:not([data-line-kind="plan"]) .pd-dock-stage + .pd-dock-stage::before{content:'';flex:none;width:14px;height:1px;background:color-mix(in srgb,var(--pd-line) 130%,transparent)}
.pd-dock-stage-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pd-dock-stage-time{flex:none;font-size:var(--pd-fs-2xs);font-weight:500;line-height:1.2;color:var(--pd-text-3);opacity:.8;font-variant-numeric:tabular-nums}
.pd-dock-stage.is-current .pd-dock-stage-time{color:var(--pd-accent);font-weight:600;opacity:1}
.pd-dock.is-ok .pd-dock-stage.is-current .pd-dock-stage-time{color:var(--pd-ok)}
.pd-dock.is-err .pd-dock-stage.is-current .pd-dock-stage-time{color:var(--pd-err)}
.pd-dock-stage.is-done .pd-dock-stage-time{opacity:.62}
.pd-dock-stage-dot{display:inline-flex;align-items:center;justify-content:center;width:var(--pd-dot);height:var(--pd-dot);border-radius:50%;flex:none;font-size:var(--pd-fs-tiny);font-weight:700;line-height:1;border:1.5px solid color-mix(in srgb,var(--pd-text) 22%,transparent);color:var(--pd-text-3);background:transparent;transition:background .3s ease,color .3s ease,border-color .3s ease,box-shadow .3s ease}
.pd-dock-stage.is-done{color:var(--pd-text-2)}
.pd-dock-stage.is-done .pd-dock-stage-dot{background:color-mix(in srgb,var(--pd-accent) 15%,transparent);border-color:transparent;color:var(--pd-accent)}
.pd-dock-stage.is-current{color:var(--pd-text);font-weight:600}
.pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-accent);border-color:transparent;color:#fff;box-shadow:0 0 0 3px color-mix(in srgb,var(--pd-accent) 18%,transparent)}
.pd-dock.is-running .pd-dock-stage.is-current .pd-dock-stage-dot{animation:pd-dock-pulse 2s ease-out infinite}
.pd-dock.is-ok .pd-dock-stage.is-current .pd-dock-stage-dot,.pd-dock.is-ok .pd-dock-stage.is-done .pd-dock-stage-dot{background:var(--pd-ok)}
.pd-dock.is-ok .pd-dock-stage.is-done .pd-dock-stage-dot{background:color-mix(in srgb,var(--pd-ok) 15%,transparent);color:var(--pd-ok)}
.pd-dock.is-err .pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-err)}
.pd-dock-foot-note{margin-left:auto;flex:0 1 auto;min-width:0;font-size:var(--pd-fs-sm);color:var(--pd-text-3);line-height:1.5;font-variant-numeric:tabular-nums;white-space:normal;overflow-wrap:anywhere}

/* ---------- 任务清单版式（计划型进展线）：从「卡片墙」改为一份有主次的清单 ----------
   已完成：淡底勾选，退到背景；进行中：整行浅强调底 + 左侧 2px 色条，一眼定位；待办：空心序号，安静。 */
.pd-dock-stages[data-line-kind="plan"]{flex:1 1 100%;display:flex;flex-direction:column;align-items:stretch;gap:1px;width:100%;min-width:0;margin-top:3px}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage{display:flex;align-items:flex-start;gap:9px;min-width:0;max-width:none;width:100%;padding:5px 8px;border-radius:8px;border:0;background:transparent;white-space:normal;font-size:var(--pd-fs-base);font-weight:500;line-height:1.5;color:var(--pd-text-3);transition:background .2s ease,color .2s ease}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage:hover{background:var(--pd-soft)}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage-dot{margin-top:1px;width:var(--pd-dot);height:var(--pd-dot);font-size:var(--pd-fs-tiny);background:transparent;border:1.5px solid color-mix(in srgb,var(--pd-text) 22%,transparent);color:var(--pd-text-3);box-shadow:none}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage-label{flex:1 1 auto;min-width:0;overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere;font-size:var(--pd-fs-base);line-height:1.5}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage-time{flex:none;margin-left:6px;padding-top:1.5px;font-size:var(--pd-fs-xs)}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-done{color:var(--pd-text-2)}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-done .pd-dock-stage-dot{background:color-mix(in srgb,var(--pd-accent) 15%,transparent);border-color:transparent;color:var(--pd-accent)}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{color:var(--pd-text);font-weight:600;background:color-mix(in srgb,var(--pd-accent) 9%,transparent);box-shadow:inset 2px 0 0 var(--pd-accent);padding-left:10px}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current:hover{background:color-mix(in srgb,var(--pd-accent) 11%,transparent)}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-accent);border-color:transparent;color:#fff;box-shadow:0 0 0 3px color-mix(in srgb,var(--pd-accent) 18%,transparent)}
.pd-dock.is-running .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current .pd-dock-stage-dot{animation:pd-dock-pulse 2s ease-out infinite}
.pd-dock.is-ok .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{background:color-mix(in srgb,var(--pd-ok) 9%,transparent);box-shadow:inset 2px 0 0 var(--pd-ok)}
.pd-dock.is-ok .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-ok)}
.pd-dock.is-ok .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-done .pd-dock-stage-dot{background:color-mix(in srgb,var(--pd-ok) 15%,transparent);color:var(--pd-ok)}
.pd-dock.is-err .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{background:color-mix(in srgb,var(--pd-err) 9%,transparent);box-shadow:inset 2px 0 0 var(--pd-err)}
.pd-dock.is-err .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-err)}
.pd-dock-foot:has(.pd-dock-stages[data-line-kind="plan"]) .pd-dock-foot-note{flex:1 1 100%;margin:3px 0 0;padding:8px 8px 0;border-top:1px solid color-mix(in srgb,var(--pd-line) 80%,transparent);font-size:var(--pd-fs-sm);line-height:1.5;color:var(--pd-text-3)}

/* 展开 / 收起任务清单：低调的文字按钮 + 自绘小箭头，不再是又一个胶囊 */
.pd-dock-moretasks{flex:none;align-self:flex-start;display:inline-flex;align-items:center;gap:5px;height:var(--pd-control);margin-top:2px;padding:0 var(--pd-bar-px);border:0;border-radius:var(--pd-radius-md);background:transparent;color:var(--pd-accent);font:inherit;font-size:var(--pd-fs-base-sm);font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;transition:background .2s ease,color .2s ease}
.pd-dock-moretasks::after{content:'';width:5px;height:5px;margin-top:-2px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);transition:transform .2s ease,margin .2s ease}
.pd-dock-moretasks[aria-expanded="true"]::after{transform:rotate(-135deg);margin-top:2px}
.pd-dock-moretasks:hover{background:color-mix(in srgb,var(--pd-accent) 9%,transparent)}

/* ---------- 皮肤：只覆盖局部 tokens，每套皮肤有自己的表面、层次与语气 ---------- */
.pd-dock[data-pd-theme="ink"]{--pd-accent:#6ea8ff;--pd-ok:#3ddc97;--pd-warn:#fbbf24;--pd-err:#f87171;--pd-card:#101b2e;--pd-text:#e8eefb;--pd-text-2:#aebfd8;--pd-text-3:#7f93b0;--pd-line:rgba(148,163,184,.22);--pd-surface:var(--pd-card);--pd-bar-bg:linear-gradient(165deg,#12213a 0%,#0d1728 100%);--pd-bar-shadow:0 18px 44px -24px rgba(2,8,23,.9), inset 0 1px 0 rgba(255,255,255,.04)}
.pd-dock[data-pd-theme="forest"]{--pd-accent:#46d39a;--pd-ok:#4ade80;--pd-warn:#facc15;--pd-err:#fb7185;--pd-card:#0c1f1a;--pd-text:#e6f6ef;--pd-text-2:#a7cdbd;--pd-text-3:#799f90;--pd-line:rgba(140,220,190,.2);--pd-surface:var(--pd-card);--pd-bar-bg:linear-gradient(165deg,#102a23 0%,#081814 100%);--pd-bar-shadow:0 18px 44px -24px rgba(2,14,10,.9), inset 0 1px 0 rgba(255,255,255,.04)}
.pd-dock[data-pd-theme="dusk"]{--pd-accent:#c49bff;--pd-ok:#4ade80;--pd-warn:#fbbf24;--pd-err:#fb7185;--pd-card:#1a1230;--pd-text:#f2eaff;--pd-text-2:#c9b9e6;--pd-text-3:#9786b8;--pd-line:rgba(196,170,255,.22);--pd-surface:var(--pd-card);--pd-bar-bg:linear-gradient(165deg,#241838 0%,#150e26 100%);--pd-bar-shadow:0 18px 44px -24px rgba(12,4,28,.9), inset 0 1px 0 rgba(255,255,255,.05)}

/* ---------- 设置面板：卡片内一块安静的抽屉 ---------- */
.pd-dock-settings{margin-top:10px;padding:11px 12px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--pd-line) 82%,transparent);background:var(--pd-soft);display:flex;flex-direction:column;gap:9px;color:var(--pd-text-2);font-size:var(--pd-fs-base-sm)}
.pd-dock-settings-row{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 12px;min-width:0}
.pd-dock-settings-key{flex:none;min-width:56px;font-size:var(--pd-fs-xs);font-weight:600;letter-spacing:.04em;line-height:var(--pd-control-sm);color:var(--pd-text-3)}
.pd-dock-themes{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(8.8em,100%),1fr));gap:4px;flex:1 1 300px;min-width:0}
.pd-dock-themes .pd-dock-theme{justify-content:flex-start;min-width:0}
.pd-dock-toggles{display:flex;flex-wrap:wrap;gap:4px;min-width:0}
.pd-dock-font-style{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;flex:1 1 300px;min-width:0}
.pd-dock-font-group{display:inline-flex;align-items:center;gap:5px;min-width:0}
.pd-dock-font-label{flex:none;font-size:var(--pd-fs-xs);font-weight:600;letter-spacing:.04em;color:var(--pd-text-3)}
.pd-dock-font-options{display:inline-flex;flex-wrap:wrap;gap:4px;min-width:0}
.pd-dock-font-options .pd-dock-theme{min-width:var(--pd-control-sm);justify-content:center;padding:0 calc(var(--pd-bar-px) * .85);font-size:var(--pd-fs-sm)}
.pd-dock-theme,.pd-dock-toggle{display:inline-flex;align-items:center;gap:6px;height:var(--pd-control-sm);padding:0 var(--pd-bar-px);border-radius:var(--pd-radius-md);border:1px solid transparent;background:transparent;color:var(--pd-text-2);font:inherit;font-size:var(--pd-fs-base-sm);line-height:1;cursor:pointer;white-space:nowrap;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-theme:hover,.pd-dock-toggle:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-theme[aria-checked="true"]{color:var(--pd-text);font-weight:600;border-color:color-mix(in srgb,var(--pd-accent) 52%,transparent);background:color-mix(in srgb,var(--pd-accent) 11%,transparent)}
.pd-dock-swatch{width:var(--pd-swatch);height:var(--pd-swatch);border-radius:50%;flex:none;box-shadow:inset 0 0 0 1px rgba(127,127,127,.35)}
.pd-dock-toggle.is-on{color:var(--pd-text);background:color-mix(in srgb,var(--pd-accent) 9%,transparent)}
.pd-dock-toggle-mark{display:inline-flex;align-items:center;justify-content:center;width:var(--pd-check);height:var(--pd-check);border-radius:4px;flex:none;border:1px solid color-mix(in srgb,var(--pd-text-3) 62%,transparent);font-size:var(--pd-fs-tiny);line-height:1;font-weight:800}
.pd-dock-toggle.is-on .pd-dock-toggle-mark{background:var(--pd-accent);border-color:var(--pd-accent);color:#fff}
@media (prefers-reduced-motion: reduce){
  .pd-dock,.pd-dock-glyph,.pd-dock-state::before,.pd-dock-stage-dot{animation:none !important}
  .pd-dock-fill,.pd-dock-collapse svg,.pd-dock-moretasks::after{transition:none}
}

/* ---------- 接管原生任务清单：只隐藏 DSH 自带的 todo 面板，不改任何宿主节点与宿主 React 树 ----------
   生效条件：<html data-dsh-progress-owns-todos="1">，由进度条组件在「本会话确实显示进度条」且未关闭「接管任务清单」时设置；
   组件卸载、插件停用或升级后属性消失，DSH 原生面板自动恢复，不产生遗留。 */
/* ---------- 本轮遥测条：输出/输入 token、缓存命中、工具、步骤、改动量、节奏 ---------- */
.pd-dock-telemetry{display:flex;flex-wrap:wrap;align-items:center;gap:5px 6px;margin-top:9px;min-width:0}
.pd-dock-stat{display:inline-flex;align-items:baseline;gap:4px;height:var(--pd-control);padding:0 var(--pd-bar-px);border-radius:var(--pd-radius-md);border:1px solid color-mix(in srgb,var(--pd-line) 72%,transparent);background:var(--pd-soft);color:var(--pd-text-2);font-size:var(--pd-fs-sm);line-height:var(--pd-control);white-space:nowrap;font-variant-numeric:tabular-nums}
.pd-dock-stat-key{font-size:var(--pd-fs-2xs);font-weight:600;letter-spacing:.03em;color:var(--pd-text-3)}
.pd-dock-stat-val{font-weight:650;color:var(--pd-text)}
.pd-dock-stat-sub{font-size:var(--pd-fs-2xs);color:var(--pd-text-3)}
.pd-dock-stat.is-err{border-color:color-mix(in srgb,var(--pd-err) 36%,transparent);background:color-mix(in srgb,var(--pd-err) 9%,transparent);color:var(--pd-err)}
.pd-dock-stat.is-err .pd-dock-stat-val,.pd-dock-stat.is-err .pd-dock-stat-sub{color:var(--pd-err)}

/* ---------- 健康徽标与提醒信号 ---------- */
.pd-dock-health{display:inline-flex;align-items:center;gap:5px;height:var(--pd-control);padding:0 var(--pd-bar-px);border-radius:var(--pd-radius-md);border:1px solid transparent;font-size:var(--pd-fs-xs);font-weight:600;line-height:1;white-space:nowrap}
.pd-dock-health-dot{width:5px;height:5px;border-radius:50%;background:currentColor;flex:none}
.pd-dock-health.is-good{color:var(--pd-ok);background:color-mix(in srgb,var(--pd-ok) 9%,transparent);border-color:color-mix(in srgb,var(--pd-ok) 24%,transparent)}
.pd-dock-health.is-notice{color:var(--pd-warn);background:color-mix(in srgb,var(--pd-warn) 11%,transparent);border-color:color-mix(in srgb,var(--pd-warn) 32%,transparent)}
.pd-dock-health.is-risk{color:var(--pd-err);background:color-mix(in srgb,var(--pd-err) 11%,transparent);border-color:color-mix(in srgb,var(--pd-err) 36%,transparent)}
.pd-dock-signals{display:flex;flex-wrap:wrap;gap:5px 6px;margin-top:8px;min-width:0}
.pd-dock-signal{display:inline-flex;align-items:center;gap:6px;min-height:var(--pd-control);max-width:100%;padding:3px var(--pd-bar-px);border-radius:var(--pd-radius-md);border:1px solid color-mix(in srgb,var(--pd-line) 72%,transparent);background:var(--pd-soft);color:var(--pd-text-2);font-size:var(--pd-fs-sm);line-height:1.45;overflow-wrap:anywhere}
.pd-dock-signal-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.pd-dock-signal-label{font-weight:650;white-space:nowrap}
.pd-dock-signal-detail{color:var(--pd-text-3);font-size:var(--pd-fs-xs)}
.pd-dock-signal.is-warn{color:var(--pd-warn);border-color:color-mix(in srgb,var(--pd-warn) 34%,transparent);background:color-mix(in srgb,var(--pd-warn) 8%,transparent)}
.pd-dock-signal.is-danger{color:var(--pd-err);border-color:color-mix(in srgb,var(--pd-err) 38%,transparent);background:color-mix(in srgb,var(--pd-err) 8%,transparent)}
.pd-dock-signal.is-warn .pd-dock-signal-detail,.pd-dock-signal.is-danger .pd-dock-signal-detail{color:currentColor;opacity:.82}
.pd-dock-signal.is-info{color:var(--pd-text-2)}

/* ---------- 复制进展摘要按钮：与设置齿轮同尺寸、同气质 ---------- */
.pd-dock-copy{flex:none;display:inline-flex;align-items:center;justify-content:center;width:var(--pd-control);height:var(--pd-control);padding:0;border-radius:var(--pd-radius-md);border:1px solid transparent;background:transparent;color:var(--pd-text-3);font:inherit;line-height:1;cursor:pointer;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-copy:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-copy.is-copied{color:var(--pd-ok);border-color:color-mix(in srgb,var(--pd-ok) 34%,transparent);background:color-mix(in srgb,var(--pd-ok) 10%,transparent)}

/* ---------- 子智能体逐个进度：每个成员一张小卡，带迷你进度条 ---------- */
.pd-dock-agents-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:var(--pd-block-gap);margin-top:calc(var(--pd-block-gap) + 2px);min-width:0}
.pd-dock-agent{display:flex;flex-direction:column;gap:5px;min-width:0;padding:7px 9px 8px;border-radius:8px;border:1px solid color-mix(in srgb,var(--pd-line) 78%,transparent);background:var(--pd-soft)}
.pd-dock-agent.is-active{border-color:color-mix(in srgb,var(--pd-accent) 42%,transparent);background:color-mix(in srgb,var(--pd-accent) 6%,transparent)}
.pd-dock-agent.is-idle{opacity:.72}
.pd-dock-agent-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.pd-dock-agent-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--pd-fs-base-sm);font-weight:650;color:var(--pd-text)}
.pd-dock-agent-meta{flex:none;font-size:var(--pd-fs-xs);color:var(--pd-text-3);white-space:nowrap;font-variant-numeric:tabular-nums}
.pd-dock-agent-track{display:block;width:100%;height:4px;border-radius:999px;background:color-mix(in srgb,var(--pd-text) 10%,transparent);overflow:hidden}
.pd-dock-agent-fill{display:block;height:100%;min-width:4px;border-radius:999px;background:linear-gradient(90deg,color-mix(in srgb,var(--pd-accent) 72%,transparent),var(--pd-accent));transition:width .5s cubic-bezier(.22,1,.36,1)}
.pd-dock-agent.is-idle .pd-dock-agent-fill{background:linear-gradient(90deg,color-mix(in srgb,var(--pd-ok) 60%,transparent),var(--pd-ok))}

/* ---------- 会话控制（暂停 / 终止 / 继续）与错误诊断 ---------- */
.pd-dock.is-warn{--pd-pulse:var(--pd-warn)}
.pd-dock-glyph.is-warn{background:var(--pd-warn)}
.pd-dock-state.is-warn{color:var(--pd-warn)}
.pd-dock.is-warn .pd-dock-fill{background:linear-gradient(90deg,color-mix(in srgb,var(--pd-warn) 76%,transparent),var(--pd-warn))}
.pd-dock.is-warn .pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-warn)}
.pd-dock.is-warn .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{background:color-mix(in srgb,var(--pd-warn) 9%,transparent);box-shadow:inset 2px 0 0 var(--pd-warn)}
.pd-dock.is-warn .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-warn)}
.pd-dock-ctl{flex:none;display:inline-flex;align-items:center;gap:4px}
.pd-dock-ctl-btn{display:inline-flex;align-items:center;justify-content:center;height:var(--pd-control);padding:0 var(--pd-bar-px);border-radius:var(--pd-radius-md);border:1px solid color-mix(in srgb,var(--pd-line) 88%,transparent);background:transparent;color:var(--pd-text-2);font:inherit;font-size:var(--pd-fs-sm);font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-ctl-btn:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-ctl-btn:disabled{opacity:.5;cursor:default}
.pd-dock-ctl-btn.is-pause{color:var(--pd-warn);border-color:color-mix(in srgb,var(--pd-warn) 44%,transparent)}
.pd-dock-ctl-btn.is-pause:hover:not(:disabled){background:color-mix(in srgb,var(--pd-warn) 11%,transparent)}
.pd-dock-ctl-btn.is-term{color:var(--pd-err);border-color:color-mix(in srgb,var(--pd-err) 44%,transparent)}
.pd-dock-ctl-btn.is-term:hover:not(:disabled){background:color-mix(in srgb,var(--pd-err) 10%,transparent)}
.pd-dock-ctl-btn.is-cont{color:var(--pd-accent);border-color:color-mix(in srgb,var(--pd-accent) 48%,transparent);background:color-mix(in srgb,var(--pd-accent) 10%,transparent)}
.pd-dock-ctl-btn.is-cont:hover:not(:disabled){background:color-mix(in srgb,var(--pd-accent) 16%,transparent)}
.pd-dock-ctl-err{flex:none;max-width:240px;font-size:var(--pd-fs-xs);line-height:1.4;color:var(--pd-err);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pd-dock-diag{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin-top:9px;padding:7px 9px;border-radius:8px;border:1px solid color-mix(in srgb,var(--pd-err) 34%,transparent);background:color-mix(in srgb,var(--pd-err) 7%,transparent);font-size:var(--pd-fs-sm);line-height:1.5;color:var(--pd-text-2);min-width:0}
.pd-dock-diag.is-warn{border-color:color-mix(in srgb,var(--pd-warn) 38%,transparent);background:color-mix(in srgb,var(--pd-warn) 8%,transparent)}
.pd-dock-diag.is-mute{border-color:color-mix(in srgb,var(--pd-line) 82%,transparent);background:var(--pd-soft)}
.pd-dock-diag-code{flex:none;font-family:var(--pd-font-code);font-size:var(--pd-fs-2xs);font-weight:700;letter-spacing:.02em;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--pd-err) 14%,transparent);color:var(--pd-err);white-space:nowrap}
.pd-dock-diag.is-warn .pd-dock-diag-code{background:color-mix(in srgb,var(--pd-warn) 16%,transparent);color:var(--pd-warn)}
.pd-dock-diag.is-mute .pd-dock-diag-code{background:var(--pd-soft-strong);color:var(--pd-text-2)}
.pd-dock-diag-title{font-weight:650;color:var(--pd-text);white-space:nowrap}
.pd-dock-diag-verdict{flex:none;margin-left:auto;font-size:var(--pd-fs-2xs);font-weight:700;padding:1px 7px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
.pd-dock-diag-verdict.is-retry{color:var(--pd-warn)}
.pd-dock-diag-verdict.is-fix{color:var(--pd-err)}
.pd-dock-diag-verdict.is-ok{color:var(--pd-ok)}
.pd-dock-diag-line{flex:1 1 100%;min-width:0;overflow-wrap:anywhere}
.pd-dock-diag-key{font-weight:600;color:var(--pd-text-3);margin-right:4px}

/* ==========================================================================
   六套动效皮肤（各自独立，不融合）：极光流 aurora · 点阵星云 matrix · 液态金属 chrome
   · 日蚀 eclipse · 深海 abyss · 夜莓 velvet · 青瓷 celadon
   只由 .pd-dock[data-pd-theme] 激活，不改动 auto/ink/forest/dusk 与轮末提示条。
   aurora / matrix 在卡片内放一层 aria-hidden 的 <canvas class="pd-dock-fx">（由 client.js 绘制）；
   浏览器不支持 canvas 或偏好减少动效时：canvas 不画/只画一帧，颜色、边框、按钮等 CSS 皮肤照常生效。
   ========================================================================== */
@property --pd-aurora-ang{syntax:'<angle>';inherits:false;initial-value:0deg}
@keyframes pd-aurora-spin{to{--pd-aurora-ang:360deg}}
@keyframes pd-aurora-flow{0%{background-position:0% 50%}100%{background-position:200% 50%}}
@keyframes pd-chrome-sweep{0%{transform:translateX(-160%) skewX(-18deg)}55%,100%{transform:translateX(360%) skewX(-18deg)}}
@keyframes pd-chrome-flow{0%{background-position:0% 50%}100%{background-position:200% 50%}}

.pd-dock-bar > .pd-dock-fx{position:absolute;left:0;top:0;width:100%;height:100%;display:block;pointer-events:none;z-index:0}

/* ---------- A · 极光流 aurora：深空玻璃胶囊 + 漂移极光画布 + 旋转霓虹描边 + 流光轨道 ---------- */
.pd-dock[data-pd-theme="aurora"]{
  --pd-accent:#67e8f9;--pd-ok:#34d399;--pd-warn:#fbbf24;--pd-err:#fb7185;
  --pd-text:#eef8ff;--pd-text-2:#b9d2e6;--pd-text-3:#8aa3ba;--pd-line:rgba(148,197,220,.22);
  --pd-card:#0c1526;--pd-surface:#0c1526;--pd-soft:rgba(103,232,249,.07);--pd-soft-strong:rgba(103,232,249,.14)
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-bar{
  position:relative;overflow:hidden;border-radius:calc(var(--pd-bar-radius) + 8px);padding:calc(var(--pd-bar-py) + 4px) calc(var(--pd-bar-px) + 6px) calc(var(--pd-bar-py) + 3px);border:1px solid transparent;
  background:linear-gradient(145deg,rgba(13,22,38,.92),rgba(8,13,24,.90)) padding-box,
    conic-gradient(from var(--pd-aurora-ang),rgba(148,197,220,.10) 0deg,rgba(103,232,249,.62) 105deg,rgba(165,180,252,.64) 155deg,rgba(196,181,253,.48) 205deg,rgba(148,197,220,.10) 300deg,rgba(148,197,220,.10) 360deg) border-box;
  box-shadow:0 20px 52px -24px rgba(2,8,23,.74),0 0 42px -26px rgba(103,232,249,.34),inset 0 1px 0 rgba(255,255,255,.08);
  -webkit-backdrop-filter:blur(24px) saturate(1.25);backdrop-filter:blur(24px) saturate(1.25);
  animation:pd-aurora-spin 11s linear infinite;
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-bar > :not(.pd-dock-fx){position:relative;z-index:1}
.pd-dock[data-pd-theme="aurora"] .pd-dock-glyph{
  width:calc(var(--pd-control) + 2px);height:calc(var(--pd-control) + 2px);border-radius:50%;color:#06222a;
  background:radial-gradient(circle at 35% 32%,#ffffff,#a5f3fc 45%,#22d3ee);
  box-shadow:0 0 0 3px rgba(34,211,238,.12),0 5px 12px -4px rgba(34,211,238,.38),inset 0 1px 1px rgba(255,255,255,.45)
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-glyph.is-ok{background:radial-gradient(circle at 35% 32%,#ffffff,#a7f3d0 45%,#34d399);box-shadow:0 0 0 3px rgba(52,211,153,.12),0 5px 12px -4px rgba(52,211,153,.36),inset 0 1px 1px rgba(255,255,255,.45)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-glyph.is-err{background:radial-gradient(circle at 35% 32%,#ffffff,#fecdd3 45%,#fb7185);box-shadow:0 0 0 3px rgba(251,113,133,.12),0 5px 12px -4px rgba(251,113,133,.36),inset 0 1px 1px rgba(255,255,255,.45)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-glyph.is-warn{background:radial-gradient(circle at 35% 32%,#ffffff,#fde68a 45%,#f59e0b);box-shadow:0 0 0 3px rgba(245,158,11,.12),0 5px 12px -4px rgba(245,158,11,.34),inset 0 1px 1px rgba(255,255,255,.45)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-glyph.is-muted{background:radial-gradient(circle at 35% 32%,#ffffff,#cbd5e1 45%,#64748b);box-shadow:0 5px 12px -4px rgba(148,163,184,.28),inset 0 1px 1px rgba(255,255,255,.4)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-title{
  font-size:var(--pd-fs-title-lg);font-weight:600;letter-spacing:.01em;line-height:1.3;color:transparent;
  background:linear-gradient(92deg,#f8fdff 0%,#dff7fe 42%,#c7d7ff 76%,#dcc8ff 100%);
  -webkit-background-clip:text;background-clip:text;
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-pct{
  font-size:var(--pd-fs-pct-aurora);font-weight:var(--pd-pct-weight);letter-spacing:-.04em;line-height:1;min-width:3em;
  color:#f4fbff;text-shadow:0 0 16px rgba(103,232,249,.3);
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-state{font-weight:600}
.pd-dock[data-pd-theme="aurora"] .pd-dock-state::before{box-shadow:0 0 7px color-mix(in srgb,currentColor 55%,transparent)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-track{
  height:clamp(5px,calc(var(--pd-font-base) * .571),9px);margin-top:calc(var(--pd-font-base) * .857);border-radius:999px;overflow:visible;
  background:rgba(5,12,22,.62);
  box-shadow:inset 0 1px 3px rgba(0,0,0,.5),0 0 0 1px rgba(148,197,220,.07)
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-fill{
  border-radius:999px;
  background:linear-gradient(90deg,#0e7490 0%,#22d3ee 34%,#60a5fa 68%,#a5b4fc 100%);
  background-size:200% 100%;
  box-shadow:0 0 13px rgba(103,232,249,.35),inset 0 1px 0 rgba(255,255,255,.28);
  animation:pd-aurora-flow 6.8s linear infinite;
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-fill::after{
  content:"";position:absolute;right:-6px;top:50%;width:var(--pd-thumb);height:var(--pd-thumb);margin-top:calc(var(--pd-thumb) / -2);border-radius:50%;
  background:radial-gradient(circle at 35% 32%,#ffffff,#a5f3fc 45%,#22d3ee);
  box-shadow:0 0 0 3px rgba(34,211,238,.13),0 0 14px 3px rgba(34,211,238,.4)
}
.pd-dock[data-pd-theme="aurora"].is-ok .pd-dock-fill{background:linear-gradient(90deg,#059669,#34d399 45%,#a7f3d0);background-size:200% 100%;box-shadow:0 0 13px rgba(52,211,153,.35),inset 0 1px 0 rgba(255,255,255,.28)}
.pd-dock[data-pd-theme="aurora"].is-ok .pd-dock-fill::after{background:radial-gradient(circle at 35% 32%,#ffffff,#a7f3d0 45%,#34d399);box-shadow:0 0 0 3px rgba(52,211,153,.13),0 0 14px 3px rgba(52,211,153,.4)}
.pd-dock[data-pd-theme="aurora"].is-err .pd-dock-fill{background:linear-gradient(90deg,#e11d48,#fb7185 45%,#fdba74);background-size:200% 100%;box-shadow:0 0 13px rgba(251,113,133,.35),inset 0 1px 0 rgba(255,255,255,.26)}
.pd-dock[data-pd-theme="aurora"].is-err .pd-dock-fill::after{background:radial-gradient(circle at 35% 32%,#ffffff,#fecdd3 45%,#fb7185);box-shadow:0 0 0 3px rgba(251,113,133,.13),0 0 14px 3px rgba(251,113,133,.4)}
.pd-dock[data-pd-theme="aurora"].is-warn .pd-dock-fill{background:linear-gradient(90deg,#d97706,#fbbf24 45%,#fde68a);background-size:200% 100%;box-shadow:0 0 13px rgba(251,191,36,.32),inset 0 1px 0 rgba(255,255,255,.28)}
.pd-dock[data-pd-theme="aurora"].is-warn .pd-dock-fill::after{background:radial-gradient(circle at 35% 32%,#ffffff,#fde68a 45%,#f59e0b);box-shadow:0 0 0 3px rgba(245,158,11,.13),0 0 14px 3px rgba(245,158,11,.38)}
.pd-dock[data-pd-theme="aurora"].is-muted .pd-dock-fill{background:linear-gradient(90deg,#475569,#94a3b8 50%,#cbd5e1);background-size:200% 100%;box-shadow:0 0 10px rgba(148,163,184,.25),inset 0 1px 0 rgba(255,255,255,.2)}
.pd-dock[data-pd-theme="aurora"].is-muted .pd-dock-fill::after{background:radial-gradient(circle at 35% 32%,#ffffff,#cbd5e1 45%,#64748b);box-shadow:0 0 0 3px rgba(148,163,184,.11),0 0 11px 2px rgba(148,163,184,.28)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-stage-dot{border-color:rgba(148,197,220,.28)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-stage.is-current .pd-dock-stage-dot{box-shadow:0 0 0 3px rgba(103,232,249,.12),0 0 10px rgba(103,232,249,.35)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-ctl-btn{
  height:calc(var(--pd-control) + 2px);padding:0 calc(var(--pd-bar-px) - 1px);border-radius:11px;border:1px solid rgba(255,255,255,.16);
  background:linear-gradient(180deg,rgba(255,255,255,.12),rgba(255,255,255,.035));
  color:#dbe7f3;font-weight:600;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.16),0 4px 12px rgba(0,0,0,.3);
  transition:transform .16s ease,box-shadow .2s ease,background .2s ease,color .2s ease;
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-ctl-btn:hover:not(:disabled){transform:translateY(-1px);color:#ffffff;box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 6px 16px rgba(0,0,0,.38)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-ctl-btn:active:not(:disabled){transform:translateY(0)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-ctl-btn.is-pause{color:#fde68a;border-color:rgba(251,191,36,.5);background:linear-gradient(180deg,rgba(251,191,36,.2),rgba(251,191,36,.05))}
.pd-dock[data-pd-theme="aurora"] .pd-dock-ctl-btn.is-term{color:#fecdd3;border-color:rgba(251,113,133,.52);background:linear-gradient(180deg,rgba(244,63,94,.22),rgba(244,63,94,.06))}
.pd-dock[data-pd-theme="aurora"] .pd-dock-ctl-btn.is-cont{color:#04222a;border-color:rgba(103,232,249,.6);background:linear-gradient(180deg,#a5f3fc,#67e8f9);font-weight:600;box-shadow:0 0 14px rgba(103,232,249,.28),inset 0 1px 0 rgba(255,255,255,.55)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-ctl-btn.is-cont:hover:not(:disabled){color:#021418;box-shadow:0 0 18px rgba(103,232,249,.38),inset 0 1px 0 rgba(255,255,255,.65)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-stat{border-radius:999px;background:rgba(103,232,249,.06);border-color:rgba(103,232,249,.2)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-health{border-radius:999px}
.pd-dock[data-pd-theme="aurora"] .pd-dock-signal{border-radius:999px;background:rgba(103,232,249,.05);border-color:rgba(148,197,220,.2)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-agent{border-radius:12px;background:rgba(103,232,249,.05);border-color:rgba(103,232,249,.18)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-diag{
  border-radius:12px;border-color:rgba(251,113,133,.4);
  background:linear-gradient(120deg,rgba(60,18,28,.58),rgba(34,18,28,.44));
  box-shadow:0 0 32px -14px rgba(244,63,94,.55),inset 0 1px 0 rgba(255,255,255,.07)
}
.pd-dock[data-pd-theme="aurora"] .pd-dock-diag.is-warn{border-color:rgba(251,191,36,.42);background:linear-gradient(120deg,rgba(60,44,16,.52),rgba(34,26,14,.42));box-shadow:0 0 32px -14px rgba(251,191,36,.5),inset 0 1px 0 rgba(255,255,255,.07)}
.pd-dock[data-pd-theme="aurora"] .pd-dock-diag.is-mute{border-color:rgba(148,197,220,.22);background:rgba(148,163,184,.08);box-shadow:none}
.pd-dock[data-pd-theme="aurora"] .pd-dock-diag-code{border-radius:7px;text-shadow:0 0 12px currentColor}
.pd-dock[data-pd-theme="aurora"] .pd-dock-settings{border-radius:14px;background:rgba(8,13,24,.5);border-color:rgba(103,232,249,.2)}
.pd-dock[data-pd-theme="aurora"].is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 2px) calc(var(--pd-bar-px) + 2px)}
.pd-dock[data-pd-theme="aurora"].is-collapsed .pd-dock-title{font-size:var(--pd-fs-md)}

/* ---------- B · 点阵星云 matrix：深靛星图 + 缓慢旋转的粒子星河 + 克制的无衬线排印 ---------- */
.pd-dock[data-pd-theme="matrix"]{
  --pd-accent:#84aae8;--pd-ok:#84bca4;--pd-warn:#d3af7c;--pd-err:#d18c96;
  --pd-text:#e8eef9;--pd-text-2:#b6c5db;--pd-text-3:#8193aa;--pd-line:rgba(132,170,232,.18);
  --pd-card:#070b16;--pd-surface:#070b16;--pd-soft:rgba(132,170,232,.06);--pd-soft-strong:rgba(132,170,232,.12);
  --pd-font-display:"Avenir Next","Optima","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --pd-progress:var(--pd-accent);--pd-pct-weight-default:400;
}
.pd-dock[data-pd-theme="matrix"].is-ok{--pd-progress:var(--pd-ok)}
.pd-dock[data-pd-theme="matrix"].is-warn{--pd-progress:var(--pd-warn)}
.pd-dock[data-pd-theme="matrix"].is-err{--pd-progress:var(--pd-err)}
.pd-dock[data-pd-theme="matrix"].is-muted{--pd-progress:var(--pd-text-3)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-bar{
  position:relative;overflow:hidden;border-radius:clamp(13px,calc(var(--pd-font-base) * 1.02),18px);
  padding:calc(var(--pd-bar-py) + 5px) calc(var(--pd-bar-px) + 7px) calc(var(--pd-bar-py) + 4px);
  border:1px solid rgba(148,174,214,.15);color:var(--pd-text);font-family:var(--pd-font-sans);
  background:radial-gradient(120% 180% at 28% -30%,#182238 0%,#0d1424 38%,#070b16 100%);
  box-shadow:0 24px 52px -30px rgba(0,0,0,.95),inset 0 1px 0 rgba(211,225,247,.07);
  -webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-bar > :not(.pd-dock-fx){position:relative;z-index:1}
.pd-dock[data-pd-theme="matrix"] .pd-dock-glyph{
  width:calc(var(--pd-control) + 2px);height:calc(var(--pd-control) + 2px);border-radius:50%;
  background:color-mix(in srgb,var(--pd-progress) 14%,transparent);color:var(--pd-progress);
  border:1px solid color-mix(in srgb,var(--pd-progress) 36%,transparent);
  box-shadow:inset 0 1px 0 rgba(231,238,250,.08);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-title{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-title-lg);font-weight:500;letter-spacing:.015em;line-height:1.28;color:#e8eef9;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-pct{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-pct-aurora);font-weight:var(--pd-pct-weight);letter-spacing:.005em;line-height:1;min-width:2.6em;
  color:var(--pd-progress);text-shadow:none;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-state{letter-spacing:.03em;font-weight:500}
.pd-dock[data-pd-theme="matrix"] .pd-dock-state::before{
  width:5px;height:5px;box-shadow:0 0 0 3px color-mix(in srgb,currentColor 13%,transparent);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-track{
  height:clamp(3px,calc(var(--pd-font-base) * .24),5px);margin-top:calc(var(--pd-font-base) * .857);border-radius:999px;overflow:visible;
  background:rgba(154,177,214,.12);box-shadow:inset 0 0 0 1px rgba(155,180,220,.04);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-fill{
  border-radius:999px;min-width:0;overflow:visible;transition:width .5s ease;
  background:linear-gradient(90deg,color-mix(in srgb,var(--pd-progress) 32%,transparent),var(--pd-progress));
  box-shadow:0 0 10px color-mix(in srgb,var(--pd-progress) 18%,transparent);animation:none;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-fill::after{
  content:"";position:absolute;right:-3px;top:50%;width:7px;height:7px;border-radius:50%;
  transform:translateY(-50%);pointer-events:none;
  background:radial-gradient(circle at 35% 30%,#f6f8ff,var(--pd-progress) 62%);
  box-shadow:0 0 8px color-mix(in srgb,var(--pd-progress) 28%,transparent);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stage{letter-spacing:.01em}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stage-dot{
  border-radius:50%;border-color:rgba(141,169,212,.32);color:#8095b3;font-family:inherit;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stage.is-done .pd-dock-stage-dot{
  background:color-mix(in srgb,var(--pd-progress) 12%,transparent);border-color:transparent;color:var(--pd-progress);font-weight:600;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stage.is-current .pd-dock-stage-dot{
  border-color:transparent;color:#07101e;background:var(--pd-progress);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--pd-progress) 13%,transparent);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage{border-radius:calc(var(--pd-radius-md) * .9)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{
  box-shadow:inset 2px 0 0 var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 7%,transparent);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-ctl-btn{
  height:calc(var(--pd-control) + 2px);padding:0 calc(var(--pd-bar-px) * .8);border-radius:999px;
  border:1px solid rgba(148,174,214,.22);background:rgba(149,176,217,.055);color:#b9cbe4;
  font-family:inherit;font-weight:500;letter-spacing:.02em;
  transition:transform .16s ease,background .22s ease,border-color .22s ease,color .22s ease;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-ctl-btn:hover:not(:disabled){
  color:#e8eef9;border-color:rgba(148,174,214,.4);background:rgba(149,176,217,.12);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-ctl-btn.is-pause{color:#d0b183;border-color:rgba(208,177,131,.32);background:rgba(208,177,131,.08)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-ctl-btn.is-term{color:#d68f99;border-color:rgba(214,143,153,.32);background:rgba(214,143,153,.08)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-ctl-btn.is-cont{
  color:#0a1424;border-color:rgba(188,210,245,.55);font-weight:600;
  background:linear-gradient(180deg,#b9cef0,#84aae8);
  box-shadow:0 4px 12px -6px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.28);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-ctl-btn.is-cont:hover:not(:disabled){
  color:#07111f;background:linear-gradient(180deg,#c9dbf6,#95b7ec);border-color:rgba(202,222,252,.65);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-gear,
.pd-dock[data-pd-theme="matrix"] .pd-dock-collapse,
.pd-dock[data-pd-theme="matrix"] .pd-dock-copy,
.pd-dock[data-pd-theme="matrix"] .pd-dock-moretasks{border-radius:50%}
.pd-dock[data-pd-theme="matrix"] .pd-dock-gear:hover,
.pd-dock[data-pd-theme="matrix"] .pd-dock-collapse:hover,
.pd-dock[data-pd-theme="matrix"] .pd-dock-copy:hover{color:#dbe7f7;background:rgba(132,170,232,.1)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stat{
  border-radius:12px;border-color:rgba(148,174,214,.14);background:rgba(132,170,232,.045);font-family:inherit;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stat-key{color:#869ab7;letter-spacing:.06em}
.pd-dock[data-pd-theme="matrix"] .pd-dock-stat-val{color:#dce7f7}
.pd-dock[data-pd-theme="matrix"] .pd-dock-health{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="matrix"] .pd-dock-signal,
.pd-dock[data-pd-theme="matrix"] .pd-dock-agent{
  border-radius:12px;background:rgba(132,170,232,.04);border-color:rgba(148,174,214,.14);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-agent.is-active{border-color:rgba(132,170,232,.4);background:rgba(132,170,232,.08)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-diag{
  border-radius:12px;border-color:rgba(209,140,150,.35);background:rgba(32,17,27,.6);font-family:inherit;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-diag.is-warn{border-color:rgba(211,175,124,.35);background:rgba(37,29,20,.6)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-diag.is-mute{border-color:rgba(140,160,195,.18);background:rgba(140,160,195,.04)}
.pd-dock[data-pd-theme="matrix"] .pd-dock-diag-code{border-radius:8px;text-shadow:none}
.pd-dock[data-pd-theme="matrix"] .pd-dock-diag-verdict{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="matrix"] .pd-dock-settings{
  border-radius:14px;border-color:rgba(148,174,214,.16);background:rgba(10,16,30,.55);font-family:inherit;
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-theme,
.pd-dock[data-pd-theme="matrix"] .pd-dock-toggle{border-radius:999px;font-family:inherit}
.pd-dock[data-pd-theme="matrix"] .pd-dock-theme[aria-checked="true"]{
  border-color:rgba(132,170,232,.42);background:rgba(132,170,232,.1);box-shadow:inset 0 1px 0 rgba(255,255,255,.05);
}
.pd-dock[data-pd-theme="matrix"] .pd-dock-swatch{border-radius:50%}
.pd-dock[data-pd-theme="matrix"].is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 2px) var(--pd-bar-px)}
.pd-dock[data-pd-theme="matrix"].is-collapsed .pd-dock-title{font-size:var(--pd-fs-md)}

/* ---------- C · 液态金属 chrome：枪灰镀铬胶囊 + 斜向扫光 + 虹彩描边 + 银色液态轨道 ---------- */
.pd-dock[data-pd-theme="chrome"]{
  --pd-accent:#8fe9ff;--pd-ok:#86efac;--pd-warn:#fcd34d;--pd-err:#fda4af;
  --pd-text:#f5f9fd;--pd-text-2:#c8d3df;--pd-text-3:#8fa1b5;--pd-line:rgba(203,225,245,.2);
  --pd-card:#131922;--pd-surface:#131922;--pd-soft:rgba(226,238,252,.06);--pd-soft-strong:rgba(226,238,252,.11)
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-bar{
  position:relative;overflow:hidden;border-radius:calc(var(--pd-bar-radius) + 16px);padding:calc(var(--pd-bar-py) + 4px) calc(var(--pd-bar-px) + 9px) calc(var(--pd-bar-py) + 3px);border:1px solid transparent;
  background:linear-gradient(155deg,#252f3c 0%,#2c3847 24%,#171f2a 58%,#0d131b 100%) padding-box,
    linear-gradient(125deg,rgba(255,255,255,.55),rgba(159,232,255,.42) 28%,rgba(255,255,255,.12) 50%,rgba(180,196,255,.38) 74%,rgba(255,255,255,.5)) border-box;
  box-shadow:0 24px 58px -24px rgba(0,0,0,.72),0 0 46px -28px rgba(125,211,252,.34),0 0 72px -48px rgba(196,181,253,.28),inset 0 1px 0 rgba(255,255,255,.3),inset 0 -1px 0 rgba(255,255,255,.06);
  -webkit-backdrop-filter:blur(24px) saturate(1.25);backdrop-filter:blur(24px) saturate(1.25)
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-bar::before{
  content:"";position:absolute;top:-20%;bottom:-20%;left:0;width:36%;z-index:0;pointer-events:none;mix-blend-mode:screen;
  background:linear-gradient(105deg,transparent 0%,rgba(255,255,255,.04) 30%,rgba(255,255,255,.12) 50%,rgba(255,255,255,.04) 70%,transparent 100%);
  transform:translateX(-160%) skewX(-18deg);
  animation:pd-chrome-sweep 9.5s cubic-bezier(.45,0,.25,1) infinite
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-bar > *{position:relative;z-index:1}
.pd-dock[data-pd-theme="chrome"] .pd-dock-glyph{
  width:calc(var(--pd-control) + 4px);height:calc(var(--pd-control) + 4px);border-radius:50%;color:#0f1722;
  background:radial-gradient(circle at 32% 26%,#ffffff 0%,#dbe6f2 26%,#9fb0c4 52%,#5b6b7e 78%,#c9d6e4 100%);
  box-shadow:inset 0 1px 1px rgba(255,255,255,.85),inset 0 -2px 3px rgba(0,0,0,.35),0 3px 8px rgba(0,0,0,.42),0 0 12px rgba(148,197,252,.22)
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-glyph.is-accent{background:radial-gradient(circle at 32% 26%,#ffffff 0%,#e0f7ff 26%,#93d7ea 52%,#4d8194 78%,#c6eaf3 100%);box-shadow:inset 0 1px 1px rgba(255,255,255,.85),inset 0 -2px 3px rgba(0,30,40,.35),0 3px 8px rgba(0,0,0,.42),0 0 12px rgba(125,211,252,.26)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-glyph.is-ok{background:radial-gradient(circle at 32% 26%,#ffffff 0%,#d9fbe9 26%,#8fd9b3 52%,#3f7d5c 78%,#c2eed8 100%);box-shadow:inset 0 1px 1px rgba(255,255,255,.85),inset 0 -2px 3px rgba(0,40,20,.35),0 3px 8px rgba(0,0,0,.42),0 0 12px rgba(134,239,172,.24)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-glyph.is-err{background:radial-gradient(circle at 32% 26%,#ffffff 0%,#ffe1e5 26%,#eda4ad 52%,#93454f 78%,#f7cdd2 100%);box-shadow:inset 0 1px 1px rgba(255,255,255,.85),inset 0 -2px 3px rgba(60,0,10,.35),0 3px 8px rgba(0,0,0,.42),0 0 12px rgba(253,164,175,.24)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-glyph.is-warn{background:radial-gradient(circle at 32% 26%,#ffffff 0%,#fff0cc 26%,#efd08c 52%,#937a3f 78%,#faecc8 100%);box-shadow:inset 0 1px 1px rgba(255,255,255,.85),inset 0 -2px 3px rgba(60,40,0,.35),0 3px 8px rgba(0,0,0,.42),0 0 12px rgba(252,211,77,.24)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-glyph.is-muted{background:radial-gradient(circle at 32% 26%,#f1f5f9 0%,#cbd5e1 30%,#8091a5 55%,#4b5a6b 80%,#aebccb 100%);box-shadow:inset 0 1px 1px rgba(255,255,255,.8),inset 0 -2px 3px rgba(0,0,0,.4),0 3px 8px rgba(0,0,0,.36)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-title{
  font-size:var(--pd-fs-title);font-weight:600;letter-spacing:.01em;line-height:1.3;color:transparent;
  background:linear-gradient(100deg,#fbfdff 0%,#dbe2ff 28%,#eef3f8 50%,#c2ecf5 76%,#f7fbff 100%);
  background-size:220% 100%;-webkit-background-clip:text;background-clip:text;
  animation:pd-chrome-flow 10s linear infinite
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-pct{
  font-size:var(--pd-fs-pct-chrome);font-weight:var(--pd-pct-weight);letter-spacing:-.035em;line-height:1;min-width:2.95em;
  color:transparent;background:linear-gradient(180deg,#ffffff 0%,#dbe7f5 42%,#a9bbcd 55%,#eef6ff 74%,#c5d3e1 100%);
  -webkit-background-clip:text;background-clip:text;
  filter:drop-shadow(0 1px 1px rgba(0,0,0,.5)) drop-shadow(0 0 10px rgba(160,220,255,.22))
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-state{font-weight:600}
.pd-dock[data-pd-theme="chrome"] .pd-dock-state::before{box-shadow:0 0 7px color-mix(in srgb,currentColor 55%,transparent)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-track{
  height:clamp(5px,calc(var(--pd-font-base) * .571),9px);margin-top:calc(var(--pd-font-base) * .857);border-radius:999px;overflow:visible;
  background:linear-gradient(180deg,rgba(0,0,0,.58),rgba(148,163,184,.13));
  box-shadow:inset 0 1px 2px rgba(0,0,0,.66),inset 0 -1px 0 rgba(255,255,255,.06),0 1px 0 rgba(255,255,255,.05)
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-fill{
  border-radius:999px;
  background:linear-gradient(90deg,#5f7186 0%,#dbe6f1 18%,#7dd3fc 38%,#c7d2fe 56%,#f8fafc 72%,#94a3b8 88%,#e2e8f0 100%);
  background-size:220% 100%;
  box-shadow:0 0 12px rgba(170,220,255,.32),inset 0 1px 0 rgba(255,255,255,.75),inset 0 -1px 1px rgba(0,0,0,.25);
  animation:pd-chrome-flow 7s linear infinite
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-fill::after{
  content:"";position:absolute;right:-5px;top:50%;width:var(--pd-thumb);height:var(--pd-thumb);margin-top:calc(var(--pd-thumb) / -2);border-radius:50%;
  background:radial-gradient(circle at 34% 30%,#ffffff 0%,#e2e8f0 34%,#94a3b8 66%,#f8fafc 100%);
  box-shadow:0 0 0 2px rgba(255,255,255,.12),0 0 13px 3px rgba(186,230,253,.38),inset 0 -1px 2px rgba(0,0,0,.35)
}
.pd-dock[data-pd-theme="chrome"].is-ok .pd-dock-fill{background:linear-gradient(90deg,#3f7d5c 0%,#d9fbe9 22%,#86efac 42%,#f8fafc 60%,#4ade80 80%,#d1fae5 100%);background-size:220% 100%;box-shadow:0 0 12px rgba(134,239,172,.34),inset 0 1px 0 rgba(255,255,255,.75),inset 0 -1px 1px rgba(0,0,0,.25)}
.pd-dock[data-pd-theme="chrome"].is-ok .pd-dock-fill::after{background:radial-gradient(circle at 34% 30%,#ffffff 0%,#d9fbe9 34%,#86efac 66%,#f8fafc 100%);box-shadow:0 0 0 2px rgba(134,239,172,.12),0 0 13px 3px rgba(134,239,172,.34),inset 0 -1px 2px rgba(0,0,0,.35)}
.pd-dock[data-pd-theme="chrome"].is-err .pd-dock-fill{background:linear-gradient(90deg,#93454f 0%,#ffe1e5 22%,#fb7185 42%,#fff1f2 60%,#f43f5e 80%,#ffe4e6 100%);background-size:220% 100%;box-shadow:0 0 12px rgba(253,164,175,.34),inset 0 1px 0 rgba(255,255,255,.75),inset 0 -1px 1px rgba(0,0,0,.25)}
.pd-dock[data-pd-theme="chrome"].is-err .pd-dock-fill::after{background:radial-gradient(circle at 34% 30%,#ffffff 0%,#ffe1e5 34%,#fb7185 66%,#fff1f2 100%);box-shadow:0 0 0 2px rgba(253,164,175,.12),0 0 13px 3px rgba(253,164,175,.34),inset 0 -1px 2px rgba(0,0,0,.35)}
.pd-dock[data-pd-theme="chrome"].is-warn .pd-dock-fill{background:linear-gradient(90deg,#937a3f 0%,#fff0cc 22%,#fcd34d 42%,#fffbeb 60%,#fbbf24 80%,#fef3c7 100%);background-size:220% 100%;box-shadow:0 0 12px rgba(252,211,77,.34),inset 0 1px 0 rgba(255,255,255,.75),inset 0 -1px 1px rgba(0,0,0,.25)}
.pd-dock[data-pd-theme="chrome"].is-warn .pd-dock-fill::after{background:radial-gradient(circle at 34% 30%,#ffffff 0%,#fff0cc 34%,#fcd34d 66%,#fffbeb 100%);box-shadow:0 0 0 2px rgba(252,211,77,.12),0 0 13px 3px rgba(252,211,77,.34),inset 0 -1px 2px rgba(0,0,0,.35)}
.pd-dock[data-pd-theme="chrome"].is-muted .pd-dock-fill{background:linear-gradient(90deg,#4b5a6b 0%,#cbd5e1 24%,#94a3b8 46%,#e2e8f0 64%,#64748b 84%,#cbd5e1 100%);background-size:220% 100%;box-shadow:0 0 10px rgba(203,213,225,.25),inset 0 1px 0 rgba(255,255,255,.7)}
.pd-dock[data-pd-theme="chrome"].is-muted .pd-dock-fill::after{background:radial-gradient(circle at 34% 30%,#ffffff 0%,#e2e8f0 34%,#94a3b8 66%,#f1f5f9 100%);box-shadow:0 0 0 2px rgba(203,213,225,.1),0 0 11px 2px rgba(203,213,225,.26)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-stage-dot{border-color:rgba(203,225,245,.3);color:#a8bccf}
.pd-dock[data-pd-theme="chrome"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{background:rgba(226,238,252,.09);box-shadow:inset 2px 0 0 rgba(226,238,252,.55)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn{
  height:calc(var(--pd-control) + 3px);padding:0 var(--pd-bar-px);border-radius:999px;border:1px solid rgba(203,225,245,.24);color:#dbe7f3;font-weight:600;
  background:linear-gradient(180deg,rgba(226,238,252,.14),rgba(226,238,252,.05));
  box-shadow:inset 0 1px 0 rgba(255,255,255,.16),0 3px 8px rgba(0,0,0,.28);
  transition:transform .16s ease,box-shadow .2s ease,background .2s ease,color .2s ease,border-color .2s ease
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn.is-pause{color:#fde6b0;border-color:rgba(252,211,77,.4);background:linear-gradient(180deg,rgba(252,211,77,.16),rgba(252,211,77,.04));box-shadow:inset 0 1px 0 rgba(255,255,255,.12),0 3px 8px rgba(0,0,0,.26)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn.is-term{color:#ffd6da;border-color:rgba(253,164,175,.4);background:linear-gradient(180deg,rgba(253,164,175,.14),rgba(253,164,175,.04));box-shadow:inset 0 1px 0 rgba(255,255,255,.12),0 3px 8px rgba(0,0,0,.26)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn.is-cont{color:#04202a;border-color:rgba(210,250,255,.75);background:linear-gradient(180deg,#bdf5ff 0%,#8fe4f2 48%,#62c9dd 52%,#a7eef7 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,.7),inset 0 -1px 2px rgba(0,40,55,.25),0 4px 12px rgba(0,0,0,.32),0 0 14px -6px rgba(103,232,249,.5)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn:hover:not(:disabled){transform:translateY(-1px);color:#ffffff;border-color:rgba(226,238,252,.42);background:linear-gradient(180deg,rgba(226,238,252,.22),rgba(226,238,252,.09));box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 5px 12px rgba(0,0,0,.34)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn.is-pause:hover:not(:disabled){color:#fff0c7;border-color:rgba(252,211,77,.56);background:linear-gradient(180deg,rgba(252,211,77,.24),rgba(252,211,77,.08))}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn.is-term:hover:not(:disabled){color:#ffe3e6;border-color:rgba(253,164,175,.56);background:linear-gradient(180deg,rgba(253,164,175,.22),rgba(253,164,175,.07))}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn.is-cont:hover:not(:disabled){color:#031b22;border-color:rgba(210,250,255,.85);background:linear-gradient(180deg,#d2faff 0%,#a4eef7 48%,#72d4e5 52%,#bdf4fa 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,.78),inset 0 -1px 2px rgba(0,40,55,.25),0 5px 13px rgba(0,0,0,.34),0 0 16px -6px rgba(103,232,249,.6)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-ctl-btn:active:not(:disabled){transform:translateY(0)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-stat{border-radius:999px;background:rgba(226,238,252,.06);border-color:rgba(203,225,245,.2)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-health{border-radius:999px}
.pd-dock[data-pd-theme="chrome"] .pd-dock-signal{border-radius:999px;background:rgba(226,238,252,.05);border-color:rgba(203,225,245,.2)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-agent{border-radius:16px;background:rgba(226,238,252,.05);border-color:rgba(203,225,245,.2)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-diag{
  border-radius:16px;border-color:rgba(253,164,175,.4);
  background:linear-gradient(160deg,rgba(40,22,28,.72),rgba(26,18,24,.6));
  box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 0 34px -14px rgba(251,113,133,.55)
}
.pd-dock[data-pd-theme="chrome"] .pd-dock-diag.is-warn{border-color:rgba(252,211,77,.4);background:linear-gradient(160deg,rgba(52,40,16,.7),rgba(30,24,12,.6));box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 0 34px -14px rgba(251,191,36,.55)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-diag.is-mute{border-color:rgba(203,225,245,.22);background:rgba(226,238,252,.06);box-shadow:none}
.pd-dock[data-pd-theme="chrome"] .pd-dock-diag-code{border-radius:6px;box-shadow:inset 0 1px 0 rgba(255,255,255,.15)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-settings{border-radius:16px;border-color:rgba(203,225,245,.2);background:rgba(226,238,252,.055)}
.pd-dock[data-pd-theme="chrome"] .pd-dock-theme,.pd-dock[data-pd-theme="chrome"] .pd-dock-toggle{border-radius:999px}
.pd-dock[data-pd-theme="chrome"] .pd-dock-theme[aria-checked="true"]{border-color:rgba(226,238,252,.45);background:linear-gradient(180deg,rgba(226,238,252,.2),rgba(226,238,252,.08));box-shadow:inset 0 1px 0 rgba(255,255,255,.3)}
.pd-dock[data-pd-theme="chrome"].is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 1px) calc(var(--pd-bar-px) + 6px)}
.pd-dock[data-pd-theme="chrome"].is-collapsed .pd-dock-title{font-size:var(--pd-fs-lg)}

/* ---------- D · 日蚀 eclipse：暖曜石底 + 低亮晚霞圆盘 + 极细日冕弧 + 古典衬线数字 ---------- */
.pd-dock[data-pd-theme="eclipse"]{
  --pd-font-base:clamp(12px,calc(var(--dsh-content-font-size,14px) * .99),18px);
  --pd-font-display:"Iowan Old Style","Palatino Linotype","Book Antiqua","Songti SC","Noto Serif CJK SC",serif;
  --pd-accent:#d5b37a;--pd-ok:#9ec5a8;--pd-warn:#e0b16c;--pd-err:#d98c8c;
  --pd-card:#0b0908;--pd-surface:#0b0908;--pd-text:#f1e8d8;--pd-text-2:#cbbda6;--pd-text-3:#93866f;
  --pd-line:rgba(213,179,122,.2);--pd-soft:rgba(213,179,122,.055);--pd-soft-strong:rgba(213,179,122,.11);
  --pd-bar-bg:radial-gradient(115% 180% at 84% 12%,#241b14 0%,#100d0b 42%,#070606 100%);
  --pd-bar-shadow:0 22px 52px -28px rgba(0,0,0,.95),inset 0 1px 0 rgba(255,240,214,.06);
  --pd-progress:var(--pd-accent);--pd-pct-weight-default:400;
}
.pd-dock[data-pd-theme="eclipse"].is-ok{--pd-progress:var(--pd-ok)}
.pd-dock[data-pd-theme="eclipse"].is-warn{--pd-progress:var(--pd-warn)}
.pd-dock[data-pd-theme="eclipse"].is-err{--pd-progress:var(--pd-err)}
.pd-dock[data-pd-theme="eclipse"].is-muted{--pd-progress:var(--pd-text-3)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-bar{
  position:relative;overflow:hidden;padding:calc(var(--pd-bar-py) + 6px) calc(var(--pd-bar-px) + 8px) calc(var(--pd-bar-py) + 5px);
  border-radius:calc(var(--pd-bar-radius) * .82);border-color:rgba(213,179,122,.18);color:var(--pd-text);
  background:radial-gradient(115% 180% at 84% 12%,#241b14 0%,#100d0b 42%,#070606 100%);
  box-shadow:var(--pd-bar-shadow);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-bar > :not(.pd-dock-fx){position:relative;z-index:1}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-glyph{
  border-radius:50%;color:var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 14%,transparent);
  border:1px solid color-mix(in srgb,var(--pd-progress) 34%,transparent);box-shadow:inset 0 1px 0 rgba(255,241,218,.08);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-title{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-title-lg);font-weight:500;letter-spacing:.03em;line-height:1.27;color:#f1e8d8;
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-eta{font-family:var(--pd-font-display);letter-spacing:.02em}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-pct{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-pct-aurora);font-weight:var(--pd-pct-weight);letter-spacing:.01em;line-height:1;min-width:2.7em;
  color:var(--pd-progress);text-shadow:0 0 18px color-mix(in srgb,var(--pd-progress) 20%,transparent);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-state{letter-spacing:.05em;font-weight:500}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-state::before{width:5px;height:5px}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-track{
  height:clamp(2px,calc(var(--pd-font-base) * .18),3px);margin-top:calc(var(--pd-font-base) * .857);border-radius:999px;overflow:visible;
  background:rgba(241,232,216,.10);box-shadow:none;
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-fill{
  border-radius:999px;overflow:visible;min-width:0;
  background:linear-gradient(90deg,color-mix(in srgb,var(--pd-progress) 30%,transparent),var(--pd-progress));
  box-shadow:0 0 10px color-mix(in srgb,var(--pd-progress) 18%,transparent);transition:width .55s cubic-bezier(.22,1,.36,1);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-fill::after{
  content:"";position:absolute;right:-3px;top:50%;width:var(--pd-swatch);height:var(--pd-swatch);transform:translateY(-50%);pointer-events:none;
  border-radius:50%;background:radial-gradient(circle at 35% 30%,#fff6e2,var(--pd-progress) 60%,color-mix(in srgb,var(--pd-progress) 70%,#000) 100%);
  box-shadow:0 0 9px color-mix(in srgb,var(--pd-progress) 30%,transparent);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stage-dot{border-radius:50%;border-color:rgba(213,179,122,.28);color:#b7a98e;font-family:var(--pd-font-display)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stage.is-done .pd-dock-stage-dot{
  background:color-mix(in srgb,var(--pd-progress) 13%,transparent);border-color:transparent;color:var(--pd-progress);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stage.is-current .pd-dock-stage-dot{
  border-color:transparent;color:#1c1308;background:var(--pd-progress);box-shadow:0 0 0 3px color-mix(in srgb,var(--pd-progress) 12%,transparent);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage{border-radius:calc(var(--pd-radius-md) * .8)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{
  box-shadow:inset 2px 0 0 var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 7%,transparent);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-ctl-btn{
  border-radius:999px;border-color:rgba(213,179,122,.22);background:rgba(213,179,122,.05);color:#d4c3a4;
  font-family:inherit;letter-spacing:.025em;transition:transform .16s ease,background .22s ease,border-color .22s ease,color .22s ease;
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-ctl-btn:hover:not(:disabled){color:#f1e5cf;background:rgba(213,179,122,.11);border-color:rgba(213,179,122,.38)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-ctl-btn.is-pause{color:#e0b16c;border-color:rgba(224,177,108,.32);background:rgba(224,177,108,.08)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-ctl-btn.is-term{color:#d98c8c;border-color:rgba(217,140,140,.32);background:rgba(217,140,140,.08)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-ctl-btn.is-cont{
  color:#1a1106;border-color:rgba(238,211,160,.58);font-weight:600;
  background:linear-gradient(180deg,#e1c58f,#c29a5d);box-shadow:0 4px 12px -6px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.32);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-ctl-btn.is-cont:hover:not(:disabled){color:#180f05;background:linear-gradient(180deg,#ecd5a6,#cfa86b)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-gear,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-collapse,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-copy,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-moretasks{border-radius:50%}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-gear:hover,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-collapse:hover,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-copy:hover{color:#f1e5cf;background:rgba(213,179,122,.09)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stat{
  border-radius:12px;border-color:rgba(213,179,122,.16);background:rgba(213,179,122,.045);font-family:inherit;
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stat-key{letter-spacing:.08em;color:var(--pd-text-3)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-health{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-signal,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-agent{
  border-radius:12px;border-color:rgba(213,179,122,.16);background:rgba(213,179,122,.04);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-agent.is-active{border-color:rgba(213,179,122,.36);background:rgba(213,179,122,.07)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-diag{border-radius:12px;border-color:rgba(217,140,140,.34);background:rgba(14,10,8,.62);font-family:inherit}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-diag.is-warn{border-color:rgba(224,177,108,.34);background:rgba(30,22,14,.6)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-diag.is-mute{border-color:rgba(147,134,111,.24);background:rgba(147,134,111,.05)}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-diag-code{border-radius:8px;text-shadow:none}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-diag-verdict{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-settings{
  border-radius:14px;border-color:rgba(213,179,122,.18);background:rgba(12,9,7,.55);font-family:inherit;
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-settings-key,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-stat-key{font-family:var(--pd-font-display);letter-spacing:.08em}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-theme,
.pd-dock[data-pd-theme="eclipse"] .pd-dock-toggle{border-radius:999px}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-theme[aria-checked="true"]{
  border-color:rgba(213,179,122,.42);background:rgba(213,179,122,.1);box-shadow:inset 0 1px 0 rgba(255,255,255,.05);
}
.pd-dock[data-pd-theme="eclipse"] .pd-dock-swatch{border-radius:50%}
.pd-dock[data-pd-theme="eclipse"].is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 2px) var(--pd-bar-px)}
.pd-dock[data-pd-theme="eclipse"].is-collapsed .pd-dock-title{font-size:var(--pd-fs-md)}

/* ---------- E · 深海 abyss：午夜青蓝 + 缓慢焦散波纹 + 浮游光点 + 空气感无衬线 ---------- */
.pd-dock[data-pd-theme="abyss"]{
  --pd-font-base:clamp(12px,calc(var(--dsh-content-font-size,14px) * 1.01),18.5px);
  --pd-font-display:"Avenir Next","Optima","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --pd-accent:#6fb7c0;--pd-ok:#74b9a2;--pd-warn:#cdb07d;--pd-err:#cf8e96;
  --pd-card:#071017;--pd-surface:#071017;--pd-text:#e4f0f2;--pd-text-2:#a9c2c7;--pd-text-3:#74939a;
  --pd-line:rgba(128,185,193,.18);--pd-soft:rgba(111,183,192,.055);--pd-soft-strong:rgba(111,183,192,.11);
  --pd-bar-bg:radial-gradient(125% 180% at 15% -20%,#12313a 0%,#0a1a22 42%,#050c11 100%);
  --pd-bar-shadow:0 24px 54px -30px rgba(0,0,0,.96),inset 0 1px 0 rgba(198,232,236,.06);
  --pd-progress:var(--pd-accent);--pd-pct-weight-default:300;
}
.pd-dock[data-pd-theme="abyss"].is-ok{--pd-progress:var(--pd-ok)}
.pd-dock[data-pd-theme="abyss"].is-warn{--pd-progress:var(--pd-warn)}
.pd-dock[data-pd-theme="abyss"].is-err{--pd-progress:var(--pd-err)}
.pd-dock[data-pd-theme="abyss"].is-muted{--pd-progress:var(--pd-text-3)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-bar{
  position:relative;overflow:hidden;padding:calc(var(--pd-bar-py) + 7px) calc(var(--pd-bar-px) + 9px) calc(var(--pd-bar-py) + 6px);
  border-radius:calc(var(--pd-bar-radius) + 8px);border-color:rgba(128,185,193,.18);color:var(--pd-text);
  background:radial-gradient(125% 180% at 15% -20%,#12313a 0%,#0a1a22 42%,#050c11 100%);
  box-shadow:0 24px 54px -30px rgba(0,0,0,.96),inset 0 1px 0 rgba(198,232,236,.06);
  -webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-bar > :not(.pd-dock-fx){position:relative;z-index:1}
.pd-dock[data-pd-theme="abyss"] .pd-dock-glyph{
  width:calc(var(--pd-control) + 2px);height:calc(var(--pd-control) + 2px);border-radius:50%;
  color:var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 14%,transparent);
  border:1px solid color-mix(in srgb,var(--pd-progress) 30%,transparent);box-shadow:inset 0 1px 0 rgba(221,245,247,.08);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-title{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-title-lg);font-weight:500;letter-spacing:.03em;line-height:1.28;color:#e4f0f2;
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-pct{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-pct-aurora);font-weight:var(--pd-pct-weight);letter-spacing:.01em;line-height:1;min-width:2.7em;
  color:var(--pd-progress);text-shadow:0 0 20px color-mix(in srgb,var(--pd-progress) 16%,transparent);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-state{letter-spacing:.04em;font-weight:500}
.pd-dock[data-pd-theme="abyss"] .pd-dock-state::before{width:5px;height:5px;box-shadow:0 0 0 4px color-mix(in srgb,currentColor 10%,transparent)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-track{
  height:clamp(4px,calc(var(--pd-font-base) * .34),6px);margin-top:calc(var(--pd-font-base) * .9);border-radius:999px;overflow:hidden;
  background:rgba(111,183,192,.10);box-shadow:inset 0 1px 2px rgba(2,9,12,.3);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-fill{
  border-radius:999px;min-width:0;overflow:hidden;transition:width .55s cubic-bezier(.22,1,.36,1);
  background:linear-gradient(90deg,color-mix(in srgb,var(--pd-progress) 18%,transparent),var(--pd-progress));
  box-shadow:0 0 12px color-mix(in srgb,var(--pd-progress) 14%,transparent);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-fill::after{content:none}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stage-dot{border-radius:50%;border-color:rgba(143,194,202,.26);color:#8eb6bc;font-family:inherit}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stage.is-done .pd-dock-stage-dot{
  background:color-mix(in srgb,var(--pd-progress) 13%,transparent);border-color:transparent;color:var(--pd-progress);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stage.is-current .pd-dock-stage-dot{
  border-color:transparent;color:#04161b;background:var(--pd-progress);box-shadow:0 0 0 4px color-mix(in srgb,var(--pd-progress) 10%,transparent);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage{border-radius:calc(var(--pd-radius-md) * 1.1)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{
  box-shadow:inset 2px 0 0 var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 7%,transparent);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-ctl-btn{
  border-radius:999px;border-color:rgba(140,192,200,.22);background:rgba(140,192,200,.05);color:#c1d9dc;
  font-family:inherit;letter-spacing:.025em;transition:transform .16s ease,background .22s ease,border-color .22s ease,color .22s ease;
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-ctl-btn:hover:not(:disabled){color:#e6f4f5;background:rgba(140,192,200,.10);border-color:rgba(140,192,200,.38)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-ctl-btn.is-pause{color:#cdb07d;border-color:rgba(205,176,125,.32);background:rgba(205,176,125,.08)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-ctl-btn.is-term{color:#cf8e96;border-color:rgba(207,142,150,.32);background:rgba(207,142,150,.08)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-ctl-btn.is-cont{
  color:#04171c;border-color:rgba(170,220,228,.5);font-weight:600;
  background:linear-gradient(180deg,#9dcbd1,#6fb7c0);box-shadow:0 4px 12px -6px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.25);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-ctl-btn.is-cont:hover:not(:disabled){color:#031318;background:linear-gradient(180deg,#b1d9df,#7fc4cd)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-gear,
.pd-dock[data-pd-theme="abyss"] .pd-dock-collapse,
.pd-dock[data-pd-theme="abyss"] .pd-dock-copy,
.pd-dock[data-pd-theme="abyss"] .pd-dock-moretasks{border-radius:50%}
.pd-dock[data-pd-theme="abyss"] .pd-dock-gear:hover,
.pd-dock[data-pd-theme="abyss"] .pd-dock-collapse:hover,
.pd-dock[data-pd-theme="abyss"] .pd-dock-copy:hover{color:#e2f1f3;background:rgba(120,180,190,.09)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stat{
  border-radius:calc(var(--pd-radius-md) + 4px);border-color:rgba(140,192,200,.14);background:rgba(120,180,190,.04);font-family:inherit;
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stat-key{color:#7f9da3;letter-spacing:.05em}
.pd-dock[data-pd-theme="abyss"] .pd-dock-stat-val{color:#d9eaec}
.pd-dock[data-pd-theme="abyss"] .pd-dock-health{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="abyss"] .pd-dock-signal,
.pd-dock[data-pd-theme="abyss"] .pd-dock-agent{border-radius:calc(var(--pd-radius-md) + 4px);border-color:rgba(140,192,200,.14);background:rgba(120,180,190,.04)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-agent.is-active{border-color:rgba(111,183,192,.34);background:rgba(111,183,192,.06)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-diag{border-radius:14px;border-color:rgba(207,142,150,.35);background:rgba(6,18,23,.65);font-family:inherit}
.pd-dock[data-pd-theme="abyss"] .pd-dock-diag.is-warn{border-color:rgba(205,176,125,.34);background:rgba(22,25,20,.62)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-diag.is-mute{border-color:rgba(116,147,154,.22);background:rgba(116,147,154,.05)}
.pd-dock[data-pd-theme="abyss"] .pd-dock-diag-code{border-radius:8px;text-shadow:none}
.pd-dock[data-pd-theme="abyss"] .pd-dock-diag-verdict{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="abyss"] .pd-dock-settings{border-radius:16px;border-color:rgba(140,192,200,.16);background:rgba(7,20,26,.55);font-family:inherit}
.pd-dock[data-pd-theme="abyss"] .pd-dock-theme,
.pd-dock[data-pd-theme="abyss"] .pd-dock-toggle{border-radius:999px}
.pd-dock[data-pd-theme="abyss"] .pd-dock-theme[aria-checked="true"]{
  border-color:rgba(111,183,192,.4);background:rgba(111,183,192,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.05);
}
.pd-dock[data-pd-theme="abyss"] .pd-dock-swatch{border-radius:50%}
.pd-dock[data-pd-theme="abyss"].is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 2px) var(--pd-bar-px)}
.pd-dock[data-pd-theme="abyss"].is-collapsed .pd-dock-title{font-size:var(--pd-fs-md)}

/* ---------- F · 夜莓 velvet：深梅子酒底 + 虚焦柔光球 + 高对比时装衬线 ---------- */
.pd-dock[data-pd-theme="velvet"]{
  --pd-font-base:clamp(12px,calc(var(--dsh-content-font-size,14px) * 1.02),19px);
  --pd-font-display:"Didot","Bodoni MT","Iowan Old Style","Times New Roman","Songti SC","Noto Serif CJK SC",serif;
  --pd-accent:#d59aa8;--pd-ok:#a7c3a0;--pd-warn:#d1ad7a;--pd-err:#da8d93;
  --pd-card:#130b10;--pd-surface:#130b10;--pd-text:#f2e6e8;--pd-text-2:#c9afb6;--pd-text-3:#927a83;
  --pd-line:rgba(213,154,168,.18);--pd-soft:rgba(213,154,168,.055);--pd-soft-strong:rgba(213,154,168,.11);
  --pd-bar-bg:radial-gradient(125% 180% at 82% -8%,#321a25 0%,#1a0f15 42%,#0b0709 100%);
  --pd-bar-shadow:0 24px 54px -30px rgba(0,0,0,.96),inset 0 1px 0 rgba(255,230,235,.06);
  --pd-progress:var(--pd-accent);--pd-pct-weight-default:400;
}
.pd-dock[data-pd-theme="velvet"].is-ok{--pd-progress:var(--pd-ok)}
.pd-dock[data-pd-theme="velvet"].is-warn{--pd-progress:var(--pd-warn)}
.pd-dock[data-pd-theme="velvet"].is-err{--pd-progress:var(--pd-err)}
.pd-dock[data-pd-theme="velvet"].is-muted{--pd-progress:var(--pd-text-3)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-bar{
  position:relative;overflow:hidden;padding:calc(var(--pd-bar-py) + 7px) calc(var(--pd-bar-px) + 9px) calc(var(--pd-bar-py) + 6px);
  border-radius:calc(var(--pd-bar-radius) + 11px);border-color:rgba(213,154,168,.17);color:var(--pd-text);
  background:radial-gradient(125% 180% at 82% -8%,#321a25 0%,#1a0f15 42%,#0b0709 100%);
  box-shadow:0 24px 54px -30px rgba(0,0,0,.96),inset 0 1px 0 rgba(255,230,235,.06);
  -webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-bar > :not(.pd-dock-fx){position:relative;z-index:1}
.pd-dock[data-pd-theme="velvet"] .pd-dock-glyph{
  width:calc(var(--pd-control) + 2px);height:calc(var(--pd-control) + 2px);border-radius:50%;
  color:var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 15%,transparent);
  border:1px solid color-mix(in srgb,var(--pd-progress) 32%,transparent);box-shadow:inset 0 1px 0 rgba(255,236,240,.09);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-title{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-title-lg);font-weight:500;letter-spacing:.025em;line-height:1.27;color:#f2e6e8;
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-pct{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-pct-aurora);font-weight:var(--pd-pct-weight);letter-spacing:.01em;line-height:1;min-width:2.7em;
  color:var(--pd-progress);text-shadow:0 0 20px color-mix(in srgb,var(--pd-progress) 18%,transparent);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-state{letter-spacing:.03em;font-weight:500}
.pd-dock[data-pd-theme="velvet"] .pd-dock-state::before{width:5px;height:5px;box-shadow:0 0 0 3px color-mix(in srgb,currentColor 11%,transparent)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-track{
  height:clamp(4px,calc(var(--pd-font-base) * .32),6px);margin-top:calc(var(--pd-font-base) * .857);border-radius:999px;overflow:visible;
  background:rgba(213,154,168,.11);box-shadow:inset 0 1px 2px rgba(0,0,0,.22);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-fill{
  border-radius:999px;overflow:visible;min-width:0;transition:width .55s cubic-bezier(.22,1,.36,1);
  background:linear-gradient(90deg,color-mix(in srgb,var(--pd-progress) 22%,transparent),var(--pd-progress));
  box-shadow:0 0 14px color-mix(in srgb,var(--pd-progress) 16%,transparent);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-fill::after{
  content:"";position:absolute;right:-2px;top:50%;width:var(--pd-swatch);height:var(--pd-swatch);transform:translateY(-50%);pointer-events:none;
  border-radius:50%;background:radial-gradient(circle at 35% 30%,#fff3f4,var(--pd-progress) 62%,color-mix(in srgb,var(--pd-progress) 62%,#000) 100%);
  box-shadow:0 0 12px color-mix(in srgb,var(--pd-progress) 28%,transparent);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stage-dot{border-radius:50%;border-color:rgba(213,154,168,.26);color:#b39aa2;font-family:var(--pd-font-display)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stage.is-done .pd-dock-stage-dot{
  background:color-mix(in srgb,var(--pd-progress) 13%,transparent);border-color:transparent;color:var(--pd-progress);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stage.is-current .pd-dock-stage-dot{
  border-color:transparent;color:#1a0b10;background:var(--pd-progress);box-shadow:0 0 0 3px color-mix(in srgb,var(--pd-progress) 11%,transparent);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage{border-radius:999px}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{
  box-shadow:inset 2px 0 0 var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 7%,transparent);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-ctl-btn{
  border-radius:999px;border-color:rgba(213,154,168,.22);background:rgba(213,154,168,.055);color:#d2b9bf;
  font-family:inherit;letter-spacing:.02em;transition:transform .16s ease,background .22s ease,border-color .22s ease,color .22s ease;
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-ctl-btn:hover:not(:disabled){color:#f2e5e8;background:rgba(213,154,168,.11);border-color:rgba(213,154,168,.36)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-ctl-btn.is-pause{color:#d1ad7a;border-color:rgba(209,173,122,.32);background:rgba(209,173,122,.08)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-ctl-btn.is-term{color:#da8d93;border-color:rgba(218,141,147,.32);background:rgba(218,141,147,.08)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-ctl-btn.is-cont{
  color:#1c0a10;border-color:rgba(239,189,196,.55);font-weight:600;
  background:linear-gradient(180deg,#dfa9b1,#b9778d);box-shadow:0 4px 12px -6px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.28);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-ctl-btn.is-cont:hover:not(:disabled){color:#19080d;background:linear-gradient(180deg,#e8b8c0,#c5869b)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-gear,
.pd-dock[data-pd-theme="velvet"] .pd-dock-collapse,
.pd-dock[data-pd-theme="velvet"] .pd-dock-copy,
.pd-dock[data-pd-theme="velvet"] .pd-dock-moretasks{border-radius:50%}
.pd-dock[data-pd-theme="velvet"] .pd-dock-gear:hover,
.pd-dock[data-pd-theme="velvet"] .pd-dock-collapse:hover,
.pd-dock[data-pd-theme="velvet"] .pd-dock-copy:hover{color:#f1dfe3;background:rgba(213,154,168,.09)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stat{
  border-radius:calc(var(--pd-radius-md) + 5px);border-color:rgba(213,154,168,.14);background:rgba(213,154,168,.04);font-family:inherit;
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stat-key{color:#a08891;letter-spacing:.04em}
.pd-dock[data-pd-theme="velvet"] .pd-dock-stat-val{color:#ecdde0}
.pd-dock[data-pd-theme="velvet"] .pd-dock-health{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="velvet"] .pd-dock-signal,
.pd-dock[data-pd-theme="velvet"] .pd-dock-agent{border-radius:calc(var(--pd-radius-md) + 5px);border-color:rgba(213,154,168,.14);background:rgba(213,154,168,.04)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-agent.is-active{border-color:rgba(213,154,168,.34);background:rgba(213,154,168,.06)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-diag{border-radius:15px;border-color:rgba(218,141,147,.35);background:rgba(20,9,14,.62);font-family:inherit}
.pd-dock[data-pd-theme="velvet"] .pd-dock-diag.is-warn{border-color:rgba(209,173,122,.34);background:rgba(28,20,18,.6)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-diag.is-mute{border-color:rgba(146,122,131,.24);background:rgba(146,122,131,.05)}
.pd-dock[data-pd-theme="velvet"] .pd-dock-diag-code{border-radius:8px;text-shadow:none}
.pd-dock[data-pd-theme="velvet"] .pd-dock-diag-verdict{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="velvet"] .pd-dock-settings{border-radius:16px;border-color:rgba(213,154,168,.16);background:rgba(20,10,15,.55);font-family:inherit}
.pd-dock[data-pd-theme="velvet"] .pd-dock-theme,
.pd-dock[data-pd-theme="velvet"] .pd-dock-toggle{border-radius:999px}
.pd-dock[data-pd-theme="velvet"] .pd-dock-theme[aria-checked="true"]{
  border-color:rgba(213,154,168,.4);background:rgba(213,154,168,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.05);
}
.pd-dock[data-pd-theme="velvet"] .pd-dock-swatch{border-radius:50%}
.pd-dock[data-pd-theme="velvet"].is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 2px) var(--pd-bar-px)}
.pd-dock[data-pd-theme="velvet"].is-collapsed .pd-dock-title{font-size:var(--pd-fs-md)}

/* ---------- G · 青瓷 celadon：墨玉青底 + 铜线开片 + 薄雾 + 楷体标题 ---------- */
.pd-dock[data-pd-theme="celadon"]{
  --pd-font-base:clamp(12px,calc(var(--dsh-content-font-size,14px) * .99),18px);
  --pd-font-display:"Kaiti SC","STKaiti","KaiTi","Songti SC","Noto Serif CJK SC",serif;
  --pd-accent:#8cb8a6;--pd-ok:#82b497;--pd-warn:#c2aa7c;--pd-err:#c98f8b;
  --pd-card:#0a1210;--pd-surface:#0a1210;--pd-text:#e6eee8;--pd-text-2:#a9beb2;--pd-text-3:#768e82;
  --pd-line:rgba(140,184,166,.18);--pd-soft:rgba(140,184,166,.055);--pd-soft-strong:rgba(140,184,166,.11);
  --pd-bar-bg:radial-gradient(130% 180% at 12% -10%,#172a24 0%,#0d1714 42%,#050908 100%);
  --pd-bar-shadow:0 24px 54px -30px rgba(0,0,0,.96),inset 0 1px 0 rgba(206,232,220,.06);
  --pd-progress:var(--pd-accent);--pd-pct-weight-default:400;
}
.pd-dock[data-pd-theme="celadon"].is-ok{--pd-progress:var(--pd-ok)}
.pd-dock[data-pd-theme="celadon"].is-warn{--pd-progress:var(--pd-warn)}
.pd-dock[data-pd-theme="celadon"].is-err{--pd-progress:var(--pd-err)}
.pd-dock[data-pd-theme="celadon"].is-muted{--pd-progress:var(--pd-text-3)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-bar{
  position:relative;overflow:hidden;padding:calc(var(--pd-bar-py) + 5px) calc(var(--pd-bar-px) + 7px);
  border-radius:clamp(7px,calc(var(--pd-font-base) * .5),10px);border-color:rgba(140,184,166,.17);color:var(--pd-text);
  background:radial-gradient(130% 180% at 12% -10%,#172a24 0%,#0d1714 42%,#050908 100%);
  box-shadow:0 24px 54px -30px rgba(0,0,0,.96),inset 0 1px 0 rgba(206,232,220,.06);
  -webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-bar > :not(.pd-dock-fx){position:relative;z-index:1}
.pd-dock[data-pd-theme="celadon"] .pd-dock-glyph{
  border-radius:calc(var(--pd-radius-md) * .55);color:var(--pd-progress);
  background:color-mix(in srgb,var(--pd-progress) 12%,transparent);
  border:1px solid color-mix(in srgb,var(--pd-progress) 28%,transparent);box-shadow:inset 0 1px 0 rgba(220,238,228,.07);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-title{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-title-lg);font-weight:500;letter-spacing:.06em;line-height:1.28;color:#e6eee8;
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-pct{
  font-family:var(--pd-font-display);font-size:var(--pd-fs-pct-aurora);font-weight:var(--pd-pct-weight);letter-spacing:.02em;line-height:1;min-width:2.7em;
  color:var(--pd-progress);text-shadow:0 1px 0 rgba(0,0,0,.22);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-state{letter-spacing:.05em;font-weight:500}
.pd-dock[data-pd-theme="celadon"] .pd-dock-state::before{width:5px;height:5px;box-shadow:0 0 0 3px color-mix(in srgb,currentColor 10%,transparent)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-track{
  height:clamp(2px,calc(var(--pd-font-base) * .2),3px);margin-top:calc(var(--pd-font-base) * .857);border-radius:2px;overflow:hidden;
  background:rgba(230,238,232,.09);box-shadow:inset 0 0 0 1px rgba(140,184,166,.06);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-fill{
  border-radius:2px;min-width:0;overflow:hidden;transition:width .55s cubic-bezier(.22,1,.36,1);
  background:linear-gradient(90deg,color-mix(in srgb,var(--pd-progress) 42%,transparent),var(--pd-progress));box-shadow:none;
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-fill::after{content:none}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stage-dot{border-radius:50%;border-color:rgba(140,184,166,.26);color:#88a396;font-family:var(--pd-font-display)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stage.is-done .pd-dock-stage-dot{
  background:color-mix(in srgb,var(--pd-progress) 12%,transparent);border-color:transparent;color:var(--pd-progress);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stage.is-current .pd-dock-stage-dot{
  border-color:transparent;color:#0a1511;background:var(--pd-progress);box-shadow:0 0 0 3px color-mix(in srgb,var(--pd-progress) 11%,transparent);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage{border-radius:calc(var(--pd-radius-md) * .6)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stages[data-line-kind="plan"] .pd-dock-stage.is-current{
  box-shadow:inset 2px 0 0 var(--pd-progress);background:color-mix(in srgb,var(--pd-progress) 7%,transparent);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-ctl-btn{
  border-radius:calc(var(--pd-radius-md) * .65);border-color:rgba(140,184,166,.24);background:rgba(140,184,166,.04);color:#b9d0c3;
  font-family:inherit;letter-spacing:.04em;transition:transform .16s ease,background .22s ease,border-color .22s ease,color .22s ease;
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-ctl-btn:hover:not(:disabled){color:#edf5f0;background:rgba(140,184,166,.10);border-color:rgba(140,184,166,.38)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-ctl-btn.is-pause{color:#c2aa7c;border-color:rgba(194,170,124,.32);background:rgba(194,170,124,.08)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-ctl-btn.is-term{color:#c98f8b;border-color:rgba(201,143,139,.32);background:rgba(201,143,139,.08)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-ctl-btn.is-cont{
  color:#eaf4ee;border-color:rgba(168,212,192,.45);background:rgba(140,184,166,.16);font-weight:600;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.08);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-ctl-btn.is-cont:hover:not(:disabled){color:#f3faf6;background:rgba(140,184,166,.24);border-color:rgba(168,212,192,.55)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-gear,
.pd-dock[data-pd-theme="celadon"] .pd-dock-collapse,
.pd-dock[data-pd-theme="celadon"] .pd-dock-copy,
.pd-dock[data-pd-theme="celadon"] .pd-dock-moretasks{border-radius:calc(var(--pd-radius-md) * .55)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-gear:hover,
.pd-dock[data-pd-theme="celadon"] .pd-dock-collapse:hover,
.pd-dock[data-pd-theme="celadon"] .pd-dock-copy:hover{color:#e5f0e9;background:rgba(140,184,166,.09)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stat{
  border-radius:calc(var(--pd-radius-md) * .7);border-color:rgba(140,184,166,.14);background:rgba(140,184,166,.04);font-family:inherit;
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stat-key{color:#7f988b;letter-spacing:.06em}
.pd-dock[data-pd-theme="celadon"] .pd-dock-stat-val{color:#dbe9e0}
.pd-dock[data-pd-theme="celadon"] .pd-dock-health{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="celadon"] .pd-dock-signal,
.pd-dock[data-pd-theme="celadon"] .pd-dock-agent{border-radius:calc(var(--pd-radius-md) * .7);border-color:rgba(140,184,166,.14);background:rgba(140,184,166,.04)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-agent.is-active{border-color:rgba(140,184,166,.34);background:rgba(140,184,166,.06)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-diag{border-radius:calc(var(--pd-radius-md) * .8);border-color:rgba(201,143,139,.34);background:rgba(8,20,16,.62);font-family:inherit}
.pd-dock[data-pd-theme="celadon"] .pd-dock-diag.is-warn{border-color:rgba(194,170,124,.34);background:rgba(24,22,15,.6)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-diag.is-mute{border-color:rgba(118,142,130,.24);background:rgba(118,142,130,.05)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-diag-code{border-radius:6px;text-shadow:none}
.pd-dock[data-pd-theme="celadon"] .pd-dock-diag-verdict{border-radius:999px;letter-spacing:.03em}
.pd-dock[data-pd-theme="celadon"] .pd-dock-settings{border-radius:calc(var(--pd-radius-md) * .85);border-color:rgba(184,214,198,.14);background:rgba(8,18,15,.52);font-family:inherit}
.pd-dock[data-pd-theme="celadon"] .pd-dock-theme,
.pd-dock[data-pd-theme="celadon"] .pd-dock-toggle{border-radius:calc(var(--pd-radius-md) * .7)}
.pd-dock[data-pd-theme="celadon"] .pd-dock-theme[aria-checked="true"]{
  border-color:rgba(140,184,166,.4);background:rgba(140,184,166,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.05);
}
.pd-dock[data-pd-theme="celadon"] .pd-dock-swatch{border-radius:50%}
.pd-dock[data-pd-theme="celadon"].is-collapsed .pd-dock-bar{padding:calc(var(--pd-bar-py) - 2px) var(--pd-bar-px)}
.pd-dock[data-pd-theme="celadon"].is-collapsed .pd-dock-title{font-size:var(--pd-fs-md)}

/* 容器查询跟随进度条自身宽度（不是窗口宽度）：
   宽容器（默认桌面宽度 912px → 内容 868px）顶栏固定单行，空间不够时只截任务标题，右侧状态、ETA 与操作保持完整；
   容器 ≤820px 时状态区才允许换行并左对齐；≤560px 再收起复杂度等次要信息。 */
@container (min-width: 821px){
  .pd-dock-top{flex-wrap:nowrap}
  .pd-dock-meta{flex:none;flex-wrap:nowrap}
}
@container (max-width: 820px){
  .pd-dock-meta{margin-left:0;justify-content:flex-start}
  .pd-dock-title{flex:1 1 12em}
}
@container (max-width: 560px){
  .pd-dock-complexity{display:none}
  .pd-dock-stages[data-line-kind="plan"]{flex-basis:100%}
  .pd-dock-foot-note{margin-left:0;flex-basis:100%}
}
@container (max-width: 430px){
  .pd-dock-title{font-size:var(--pd-fs-lg)}
  .pd-dock-meta{gap:3px 6px}
  .pd-dock-pct{min-width:auto}
  .pd-dock-settings-row{gap:6px 8px}
  .pd-dock-settings-key{flex-basis:100%;min-width:0;line-height:1.4}
}

@media (prefers-reduced-motion: reduce){
  .pd-dock[data-pd-theme="aurora"] .pd-dock-bar,
  .pd-dock[data-pd-theme="aurora"] .pd-dock-fill,
  .pd-dock[data-pd-theme="aurora"] .pd-dock-title,
  .pd-dock[data-pd-theme="matrix"] .pd-dock-fill,
  .pd-dock[data-pd-theme="chrome"] .pd-dock-bar::before,
  .pd-dock[data-pd-theme="chrome"] .pd-dock-fill,
  .pd-dock[data-pd-theme="chrome"] .pd-dock-title{animation:none !important}
}

/* ==========================================================================
   v1.0 目标带（Goal Belt）—— 设计稿样式
   取自仓库 v0.8 三方向融合定稿：
     A 极光流 Aurora Flux  → 轮次轨道 / 进度
     B 点阵星云 Dot-Matrix Nebula → 状态符（七点星团）
     C 液态金属 Liquid Chrome → 胶囊外壳 / 控制按钮
   目标带是 .pd-dock-bar 的第一行（不是第二张卡片），全部取值复用插件
   现有 --pd-* token 与主题规则，不新增依赖，不改 /control 协议。
   ========================================================================== */

/* ---------- 0. 胶囊定位容器：菜单是 .pd-dock 的子元素，不进 .pd-dock-bar ---------- */
.pd-dock{position:relative}

/* ---------- 1. 目标带本体 ---------- */
.pd-gb{
  --_x:var(--pd-bar-px);
  --_t:var(--pd-bar-py);
  --pd-gb-tint:var(--pd-accent);
  position:relative;
  display:flex;
  align-items:center;
  gap:9px;
  min-width:0;
  min-height:39px;
  margin:calc(-1 * var(--_t)) calc(-1 * var(--_x)) 10px;
  padding:8px var(--_x) 9px;
  border-radius:calc(var(--pd-bar-radius) - 1px) calc(var(--pd-bar-radius) - 1px) 0 0;
  border-bottom:1px solid var(--pd-gb-hairline, color-mix(in srgb, var(--pd-line) 82%, transparent));
  background:var(--pd-gb-bg,
    linear-gradient(90deg, color-mix(in srgb, var(--pd-gb-tint) 11%, transparent) 0%, color-mix(in srgb, var(--pd-gb-tint) 3.5%, transparent) 46%, transparent 84%));
  color:var(--pd-text);
  font-family:var(--pd-font-sans);
  font-size:var(--pd-fs-md);
  line-height:1.45;
  transition:background-color .2s ease, border-color .2s ease;
}
/* 主题内边距：目标带的负边距/左右内边距必须与主题 bar 的内边距一致才能全宽贴边 */
.pd-dock[data-pd-theme="aurora"] .pd-gb{--_x:calc(var(--pd-bar-px) + 6px);--_t:calc(var(--pd-bar-py) + 4px);border-radius:calc(var(--pd-bar-radius) + 7px) calc(var(--pd-bar-radius) + 7px) 0 0}
.pd-dock[data-pd-theme="matrix"] .pd-gb{--_x:calc(var(--pd-bar-px) + 7px);--_t:calc(var(--pd-bar-py) + 5px);border-radius:calc(clamp(13px, calc(var(--pd-font-base) * 1.02), 18px) - 1px) calc(clamp(13px, calc(var(--pd-font-base) * 1.02), 18px) - 1px) 0 0}
.pd-dock[data-pd-theme="chrome"] .pd-gb{--_x:calc(var(--pd-bar-px) + 9px);--_t:calc(var(--pd-bar-py) + 4px);border-radius:calc(var(--pd-bar-radius) + 15px) calc(var(--pd-bar-radius) + 15px) 0 0}
.pd-dock[data-pd-theme="eclipse"] .pd-gb{--_x:calc(var(--pd-bar-px) + 8px);--_t:calc(var(--pd-bar-py) + 6px);border-radius:calc(var(--pd-bar-radius) * .82 - 1px) calc(var(--pd-bar-radius) * .82 - 1px) 0 0}
.pd-dock[data-pd-theme="abyss"] .pd-gb{--_x:calc(var(--pd-bar-px) + 9px);--_t:calc(var(--pd-bar-py) + 7px);border-radius:calc(var(--pd-bar-radius) + 7px) calc(var(--pd-bar-radius) + 7px) 0 0}
.pd-dock[data-pd-theme="velvet"] .pd-gb{--_x:calc(var(--pd-bar-px) + 9px);--_t:calc(var(--pd-bar-py) + 7px);border-radius:calc(var(--pd-bar-radius) + 10px) calc(var(--pd-bar-radius) + 10px) 0 0}
.pd-dock[data-pd-theme="celadon"] .pd-gb{--_x:calc(var(--pd-bar-px) + 7px);--_t:calc(var(--pd-bar-py) + 5px);border-radius:calc(clamp(7px, calc(var(--pd-font-base) * .5), 10px) - 1px) calc(clamp(7px, calc(var(--pd-font-base) * .5), 10px) - 1px) 0 0}

/* 状态色调：同一套 token，顶栏状态点、星团、轮次轨道、编辑边框一起变 */
.pd-gb.is-warn{--pd-gb-tint:var(--pd-warn)}
.pd-gb.is-err{--pd-gb-tint:var(--pd-err)}
.pd-gb.is-muted{--pd-gb-tint:var(--pd-text-3)}

/* 主题质感（只是底纹差异，结构完全一致） */
.pd-dock[data-pd-theme="aurora"] .pd-gb{
  --pd-gb-hairline:rgba(148,197,220,.20);
  --pd-gb-bg:
    radial-gradient(90% 190% at 5% 0%, color-mix(in srgb, var(--pd-gb-tint) 19%, transparent), transparent 62%),
    linear-gradient(90deg, color-mix(in srgb, var(--pd-gb-tint) 6%, transparent), transparent 72%);
}
.pd-dock[data-pd-theme="matrix"] .pd-gb{
  --pd-gb-hairline:rgba(132,170,232,.18);
  --pd-gb-bg:
    radial-gradient(rgba(132,170,232,.24) 1.05px, transparent 1.2px) 0 0 / 12px 12px,
    linear-gradient(90deg, color-mix(in srgb, var(--pd-gb-tint) 12%, transparent), transparent 80%);
}
.pd-dock[data-pd-theme="chrome"] .pd-gb{
  --pd-gb-hairline:rgba(255,255,255,.22);
  --pd-gb-bg:
    linear-gradient(100deg, rgba(255,255,255,.10) 0%, rgba(255,255,255,.025) 34%, transparent 62%),
    linear-gradient(90deg, color-mix(in srgb, var(--pd-gb-tint) 10%, transparent), transparent 82%);
}

/* ---------- 2. 状态符：点阵星云七点星团（B） ---------- */
.pd-gb-neb{flex:none;width:18px;height:18px;overflow:visible;color:var(--pd-accent);transition:color .2s ease}
.pd-gb-neb circle{fill:currentColor;opacity:.92}
.pd-gb.is-active .pd-gb-neb{filter:drop-shadow(0 0 6px color-mix(in srgb, var(--pd-accent) 55%, transparent))}
.pd-gb.is-active .pd-gb-neb circle{animation:pd-gb-breathe 2.8s ease-in-out infinite}
.pd-gb.is-active .pd-gb-neb circle:nth-child(2){animation-delay:.15s}
.pd-gb.is-active .pd-gb-neb circle:nth-child(3){animation-delay:.3s}
.pd-gb.is-active .pd-gb-neb circle:nth-child(4){animation-delay:.45s}
.pd-gb.is-active .pd-gb-neb circle:nth-child(5){animation-delay:.6s}
.pd-gb.is-active .pd-gb-neb circle:nth-child(6){animation-delay:.75s}
.pd-gb.is-active .pd-gb-neb circle:nth-child(7){animation-delay:.9s}
@keyframes pd-gb-breathe{0%,100%{opacity:.34}50%{opacity:1}}
.pd-gb.is-warn .pd-gb-neb{color:var(--pd-warn);filter:none}
.pd-gb.is-err .pd-gb-neb{color:var(--pd-err);filter:drop-shadow(0 0 5px color-mix(in srgb, var(--pd-err) 40%, transparent))}
.pd-gb.is-muted .pd-gb-neb{color:color-mix(in srgb, var(--pd-accent) 62%, var(--pd-text-3));filter:none}
.pd-gb.is-muted .pd-gb-neb circle{opacity:.72}

/* ---------- 3. 目标文字：一行说清，点开成多行 ---------- */
.pd-gb-textbtn{
  flex:1 1 auto;
  min-width:0;
  display:inline-flex;
  align-items:center;
  gap:6px;
  padding:0;
  border:0;
  border-radius:6px;
  background:transparent;
  color:inherit;
  font:inherit;
  text-align:left;
  cursor:pointer;
}
.pd-gb-label{
  flex:0 1 auto;
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  font-family:var(--pd-font-sans);
  font-size:var(--pd-fs-md);
  font-weight:500;
  letter-spacing:.005em;
  line-height:1.5;
  color:var(--pd-text);
}
.pd-dock[data-pd-theme="matrix"] .pd-gb-label{font-family:var(--pd-font-display);letter-spacing:.012em}
.pd-gb-chev{flex:none;width:12px;height:12px;color:var(--pd-text-3);transition:transform .18s ease, color .18s ease}
.pd-gb-textbtn:hover .pd-gb-chev{color:var(--pd-text-2)}
.pd-gb.is-expanded{align-items:flex-start}
.pd-gb.is-expanded .pd-gb-textbtn{align-items:flex-start}
.pd-gb.is-expanded .pd-gb-chev{transform:rotate(180deg);margin-top:4px}
.pd-gb.is-expanded .pd-gb-neb{margin-top:2px}
.pd-gb.is-expanded .pd-gb-label{flex:1 1 auto;white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere;line-height:1.55}
.pd-gb.is-expanded .pd-gb-rounds,.pd-gb.is-expanded .pd-gb-state,.pd-gb.is-expanded .pd-gb-act{margin-top:1px}

/* ---------- 4. 状态词：只说「为什么停下」 ---------- */
.pd-gb-state{
  flex:none;
  min-width:0;
  max-width:16em;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  font-size:var(--pd-fs-sm);
  font-weight:600;
  letter-spacing:.01em;
  color:var(--pd-warn);
  font-variant-numeric:tabular-nums;
}
.pd-gb.is-err .pd-gb-state{color:var(--pd-err)}
.pd-gb.is-muted .pd-gb-state{color:var(--pd-text-3);font-weight:500}

/* ---------- 5. 轮次：一个数字 + 一把极光细轨（A） ---------- */
.pd-gb-rounds{
  flex:none;
  display:inline-flex;
  align-items:center;
  gap:7px;
  white-space:nowrap;
  font-size:var(--pd-fs-sm);
  font-weight:500;
  color:var(--pd-text-2);
  font-variant-numeric:tabular-nums lining-nums;
}
.pd-gb-rounds b{font-weight:600;color:var(--pd-text)}
.pd-gb-rounds i{font-style:normal;color:var(--pd-text-3);margin:0 1px}
.pd-gb-rail{
  position:relative;
  flex:none;
  display:block;
  width:56px;
  height:3px;
  border-radius:999px;
  background:color-mix(in srgb, var(--pd-text) 11%, transparent);
  box-shadow:inset 0 1px 1px rgba(0,0,0,.35);
}
.pd-gb-rail > span{
  position:relative;
  display:block;
  height:100%;
  border-radius:999px;
  background:linear-gradient(90deg, color-mix(in srgb, var(--pd-accent) 38%, transparent) 0%, var(--pd-accent) 100%);
  box-shadow:0 0 8px color-mix(in srgb, var(--pd-accent) 48%, transparent);
}
.pd-gb-rail > span::after{
  content:'';
  position:absolute;
  right:-2px;
  top:50%;
  width:5px;
  height:5px;
  margin-top:-2.5px;
  border-radius:50%;
  background:#fff;
  box-shadow:0 0 0 2px color-mix(in srgb, var(--pd-accent) 26%, transparent), 0 0 8px 1px var(--pd-accent);
}
.pd-gb.is-warn .pd-gb-rail > span{background:linear-gradient(90deg, color-mix(in srgb, var(--pd-warn) 36%, transparent), var(--pd-warn));box-shadow:0 0 8px color-mix(in srgb, var(--pd-warn) 40%, transparent)}
.pd-gb.is-warn .pd-gb-rail > span::after{box-shadow:0 0 0 2px color-mix(in srgb, var(--pd-warn) 24%, transparent), 0 0 8px 1px var(--pd-warn)}
.pd-gb.is-err .pd-gb-rail > span{background:linear-gradient(90deg, color-mix(in srgb, var(--pd-err) 36%, transparent), var(--pd-err));box-shadow:0 0 8px color-mix(in srgb, var(--pd-err) 42%, transparent)}
.pd-gb.is-err .pd-gb-rail > span::after{box-shadow:0 0 0 2px color-mix(in srgb, var(--pd-err) 24%, transparent), 0 0 8px 1px var(--pd-err)}

/* ---------- 6. 控制：一个主轴动作 + 更多菜单（C） ---------- */
.pd-gb-act{flex:none;display:inline-flex;align-items:center;gap:4px}
.pd-gb-more{flex:none}
.pd-gb-more[aria-expanded="true"]{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-gb-menu{
  position:absolute;
  z-index:40;
  top:var(--pd-gb-menu-top, 46px);
  right:var(--pd-gb-menu-right, calc(var(--pd-bar-px) + 26px));
  display:flex;
  flex-direction:column;
  gap:1px;
  min-width:196px;
  padding:5px;
  border-radius:12px;
  border:1px solid color-mix(in srgb, var(--pd-line) 92%, transparent);
  background:color-mix(in srgb, var(--pd-card) 90%, #02040a);
  box-shadow:0 20px 46px -14px rgba(0,0,0,.7), 0 2px 10px rgba(0,0,0,.45);
  backdrop-filter:blur(18px) saturate(1.2);
  font-family:var(--pd-font-sans);
  font-size:var(--pd-fs-base-sm);
  line-height:1.3;
  color:var(--pd-text-2);
}
.pd-gb-mi{
  display:flex;
  align-items:center;
  gap:8px;
  width:100%;
  height:31px;
  padding:0 9px;
  border:0;
  border-radius:8px;
  background:transparent;
  color:var(--pd-text-2);
  font:inherit;
  text-align:left;
  white-space:nowrap;
  cursor:pointer;
}
.pd-gb-mi svg{flex:none;width:13px;height:13px;color:var(--pd-text-3)}
.pd-gb-mi small{margin-left:auto;padding-left:14px;font-size:var(--pd-fs-xs);color:var(--pd-text-3);font-variant-numeric:tabular-nums}
.pd-gb-mi:hover,.pd-gb-mi.is-focus{background:var(--pd-soft-strong);color:var(--pd-text)}
.pd-gb-mi.is-danger{color:var(--pd-err)}
.pd-gb-mi.is-danger svg{color:var(--pd-err)}
.pd-gb-mi.is-danger:hover,.pd-gb-mi.is-danger.is-focus{background:color-mix(in srgb, var(--pd-err) 13%, transparent);color:var(--pd-err)}
.pd-gb-mi.is-armed{background:color-mix(in srgb, var(--pd-err) 18%, transparent);color:var(--pd-err)}
.pd-gb-sep{height:1px;margin:4px 6px;background:color-mix(in srgb, var(--pd-line) 72%, transparent)}

/* ---------- 7. 编辑态：带内原位展开 ---------- */
.pd-gb.is-editing{display:block;padding-top:10px;padding-bottom:11px}
.pd-gb-ta{
  display:block;
  box-sizing:border-box;
  width:100%;
  min-height:58px;
  padding:8px 10px;
  resize:none;
  border-radius:10px;
  border:1px solid color-mix(in srgb, var(--pd-accent) 42%, transparent);
  background:rgba(5,12,22,.55);
  color:var(--pd-text);
  font:inherit;
  font-size:var(--pd-fs-md);
  line-height:1.55;
  outline:none;
}
.pd-gb-ta:focus{border-color:color-mix(in srgb, var(--pd-accent) 72%, transparent);box-shadow:0 0 0 2px color-mix(in srgb, var(--pd-accent) 22%, transparent)}
.pd-gb-editrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}
.pd-gb-editrow label{display:inline-flex;align-items:center;gap:6px;font-size:var(--pd-fs-sm);color:var(--pd-text-2)}
.pd-gb-num{
  box-sizing:border-box;
  width:64px;
  height:24px;
  padding:0 6px;
  border-radius:7px;
  border:1px solid color-mix(in srgb, var(--pd-accent) 32%, transparent);
  background:rgba(5,12,22,.55);
  color:var(--pd-text);
  font:inherit;
  font-size:var(--pd-fs-sm);
  font-variant-numeric:tabular-nums;
  text-align:right;
  outline:none;
}
.pd-gb-num:focus{border-color:color-mix(in srgb, var(--pd-accent) 70%, transparent);box-shadow:0 0 0 2px color-mix(in srgb, var(--pd-accent) 20%, transparent)}
.pd-gb-hint{font-size:var(--pd-fs-xs);color:var(--pd-text-3);white-space:nowrap}
.pd-gb-editbtns{margin-left:auto;display:inline-flex;align-items:center;gap:5px}
.pd-gb-err{display:flex;align-items:center;gap:5px;margin-top:7px;font-size:var(--pd-fs-sm);font-weight:500;color:var(--pd-err)}
.pd-gb-err svg{flex:none;width:12px;height:12px}

/* ---------- 8. 空闲：目标保持可见，等下一轮开始 ---------- */
.pd-gb-quiet{margin:2px 0 4px;display:flex;align-items:center;gap:8px;font-size:var(--pd-fs-base-sm);color:var(--pd-text-3)}
.pd-gb-quiet::before{content:'';flex:none;width:4px;height:4px;border-radius:50%;background:color-mix(in srgb, var(--pd-accent) 60%, var(--pd-text-3))}

/* ---------- 9. 键盘与动效偏好 ---------- */
.pd-gb-textbtn:focus-visible,.pd-gb-more:focus-visible,.pd-gb-mi:focus-visible,.pd-gb-ta:focus-visible,.pd-gb-num:focus-visible{outline:2px solid var(--pd-accent);outline-offset:1px}
@media (prefers-reduced-motion: reduce){
  .pd-gb.is-active .pd-gb-neb circle{animation:none;opacity:.92}
  .pd-gb.is-active .pd-gb-neb{filter:none}
  .pd-gb-rail > span::after{display:none}
  .pd-gb,.pd-gb-chev{transition:none}
}
html[data-dsh-reduce-motion="1"] .pd-gb.is-active .pd-gb-neb circle{animation:none;opacity:.92}

/* ---------- 10. 容器响应（容器是 .pd-dock，宽 912 / ≤820 换行 / ≤560 收轨） ---------- */
@container (max-width: 820px){
  .pd-gb{flex-wrap:wrap;row-gap:5px}
  .pd-gb-textbtn{flex:1 1 200px}
  .pd-gb-rounds{margin-left:27px}
  .pd-gb-menu{right:var(--pd-gb-menu-right, calc(var(--pd-bar-px) + 14px))}
}
@container (max-width: 560px){
  .pd-gb-rail{display:none}
  .pd-gb-state{max-width:7em}
}

/* 接管开关：只有当目标带确实渲染（存在未完成目标且用户未关闭「接管进行中的目标」）时才隐藏原生目标条；
   属性由进度条组件在根元素 html 上设置，卸载或插件停用时自动移除，原生目标条随即恢复。 */
html[data-dsh-progress-owns-goal="1"] [data-goal-bar]{display:none !important}
html[data-dsh-progress-owns-todos="1"] [data-testid="todo-panel"]{display:none !important}`
    // -----------------------------------------------------------------------
    // 本轮结束提示条：挂在对话流每一轮的末尾（conversation.chat.turnTail）。
    // 每轮结束都在消息流里显式提示一次「本轮结束 / 已交付 / 出错」，无需用户另行查看进度条。
    // -----------------------------------------------------------------------
    // -----------------------------------------------------------------------
    // 动效皮肤的画布绘制（极光流 / 点阵星云 / 日蚀 / 深海 / 夜莓 / 青瓷）。纯函数，只画在自有的 aria-hidden <canvas> 上，
    // 不读不写宿主 DOM，不改动数据、控制与无障碍语义；不支持 canvas 或减少动效时静默退回纯 CSS 皮肤。
    // -----------------------------------------------------------------------

    function auroraPalette(state) {
      var tone = liveTone(state)
      if (tone === 'ok') return [[52, 211, 153], [103, 232, 249], [163, 230, 53]]
      if (tone === 'warn') return [[251, 191, 36], [251, 113, 133], [125, 211, 252]]
      if (tone === 'err') return [[244, 63, 94], [251, 146, 60], [232, 121, 249]]
      if (tone === 'muted') return [[148, 163, 184], [125, 211, 252], [100, 116, 139]]
      return [[103, 232, 249], [167, 139, 250], [244, 114, 182]]
    }

    function particleHash(n) {
      var x = Math.sin(n * 127.1 + 311.7) * 43758.5453123
      return x - Math.floor(x)
    }

    // 每套动效皮肤只保留一个柔和的「主色」，随状态轻微偏移；其余层次用固定低饱和色，避免状态切换时整块变色。
    function toneRgb(state, base, ok, warn, err, muted) {
      var tone = liveTone(state)
      if (tone === 'ok') return ok
      if (tone === 'warn') return warn
      if (tone === 'err') return err
      if (tone === 'muted') return muted
      return base
    }

    function matrixRgb(state) {
      return toneRgb(state, [132, 170, 232], [132, 188, 164], [211, 175, 124], [209, 140, 150], [142, 155, 176])
    }

    function eclipseRgb(state) {
      return toneRgb(state, [213, 179, 122], [158, 197, 168], [224, 177, 108], [217, 140, 140], [147, 134, 111])
    }

    function abyssPalette(state) {
      var tone = liveTone(state)
      if (tone === 'ok') return [[116, 185, 162], [168, 205, 198]]
      if (tone === 'warn') return [[205, 176, 125], [160, 190, 170]]
      if (tone === 'err') return [[207, 142, 150], [145, 165, 190]]
      if (tone === 'muted') return [[116, 147, 154], [139, 157, 168]]
      return [[111, 183, 192], [88, 138, 176]]
    }

    function velvetPalette(state) {
      var tone = liveTone(state)
      if (tone === 'ok') return [[167, 195, 160], [194, 165, 156], [176, 164, 140]]
      if (tone === 'warn') return [[209, 173, 122], [170, 138, 145], [188, 162, 120]]
      if (tone === 'err') return [[218, 141, 147], [159, 131, 163], [193, 150, 143]]
      if (tone === 'muted') return [[146, 122, 131], [121, 112, 126], [156, 134, 124]]
      return [[213, 154, 168], [146, 116, 156], [194, 157, 132]]
    }

    function celadonPalette(state) {
      return [
        toneRgb(state, [140, 184, 166], [135, 185, 155], [205, 174, 123], [208, 141, 143], [136, 154, 147]),
        [91, 138, 125],
        [172, 143, 109]
      ]
    }

    function skinRgba(c, a) {
      return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + (Math.round(a * 1000) / 1000) + ')'
    }

    // ---- 动效画布共享调度器（性能）：所有画布皮肤进度条共用同一个 requestAnimationFrame 循环。
    // 页面隐藏时停帧；离屏（IntersectionObserver 判定不可见）的画布跳过绘制；最后一个画布卸载后彻底停止。
    var fxJobs = new Map()
    var fxJobSeq = 0
    var fxRaf = null
    var fxLastTs = 0
    var fxVisBound = false
    function fxGetRaf() {
      try {
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') return function (fn) { return window.requestAnimationFrame(fn) }
        if (typeof requestAnimationFrame === 'function') return function (fn) { return requestAnimationFrame(fn) }
      } catch (e) { /* ignore */ }
      return null
    }
    function fxCancelled(rafId) {
      try {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') { window.cancelAnimationFrame(rafId); return }
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      } catch (e) { /* ignore */ }
    }
    function fxDocVisible() {
      try { return typeof document === 'undefined' || document.visibilityState !== 'hidden' } catch (e) { return true }
    }
    function fxCancelFrame() {
      if (fxRaf != null) fxCancelled(fxRaf)
      fxRaf = null
      fxLastTs = 0
    }
    function fxStep(ts) {
      fxRaf = null
      if (!fxJobs.size || !fxDocVisible()) { fxLastTs = 0; return }
      var now = typeof ts === 'number' ? ts : Date.now()
      var dt = fxLastTs ? Math.min(0.1, Math.max(0, (now - fxLastTs) / 1000)) : 0
      fxLastTs = now
      var active = false
      fxJobs.forEach(function (job) {
        if (!job || job.dead || !job.onScreen) return
        active = true
        try { job.step(now, dt) } catch (e) { /* 单个画布出错不影响其它画布 */ }
      })
      if (active) fxSchedule()
      else fxLastTs = 0
    }
    function fxSchedule() {
      if (fxRaf != null || !fxJobs.size || !fxDocVisible()) return
      var raf = fxGetRaf()
      if (!raf) return
      fxRaf = raf(fxStep)
    }
    function fxOnVisibility() {
      if (fxDocVisible()) fxSchedule()
      else fxCancelFrame()
    }
    function fxRegisterJob(job) {
      var id = ++fxJobSeq
      fxJobs.set(id, job)
      if (!fxVisBound) {
        fxVisBound = true
        try { if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', fxOnVisibility) } catch (e) { /* ignore */ }
      }
      fxSchedule()
      return function () {
        job.dead = true
        fxJobs.delete(id)
        if (!fxJobs.size) {
          fxCancelFrame()
          if (fxVisBound) {
            fxVisBound = false
            try { if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', fxOnVisibility) } catch (e) { /* ignore */ }
          }
        }
      }
    }

    /** A 极光流：两团缓慢漂移的弥散光晕 + 三条相位/方向各异的极光波带（波峰描边 + 向下渐隐）。 */
    function drawAuroraSkin(ctx, w, h, t, fx) {
      ctx.clearRect(0, 0, w, h)
      if (!(w > 0) || !(h > 0)) return
      var pal = auroraPalette(fx && fx.state)
      var running = !fx || fx.state === 'running'
      var tt = t * (running ? 1 : 0.32)
      ctx.save()
      try { ctx.globalCompositeOperation = 'lighter' } catch (e) { /* ignore */ }
      for (var o = 0; o < 2; o++) {
        var oc = pal[o]
        var ox = (o === 0 ? 0.16 + 0.05 * Math.sin(tt * 0.32) : 0.84 + 0.05 * Math.cos(tt * 0.27)) * w
        var oy = (o === 0 ? 0.16 + 0.12 * Math.cos(tt * 0.24) : 0.84 + 0.14 * Math.sin(tt * 0.21)) * h
        var rad = Math.max(w, h) * (o === 0 ? 0.54 : 0.48)
        var rg = ctx.createRadialGradient(ox, oy, 0, ox, oy, rad)
        rg.addColorStop(0, skinRgba(oc, 0.17))
        rg.addColorStop(0.55, skinRgba(oc, 0.05))
        rg.addColorStop(1, skinRgba(oc, 0))
        ctx.fillStyle = rg
        ctx.fillRect(0, 0, w, h)
      }
      var ribbons = [
        { c: pal[0], base: 0.60, amp: 0.19, freq: 0.0068, speed: 0.52, phase: 0.0, fade: 0.64, alpha: 0.150 },
        { c: pal[1], base: 0.42, amp: 0.23, freq: 0.0086, speed: -0.36, phase: 1.7, fade: 0.56, alpha: 0.130 },
        { c: pal[2], base: 0.74, amp: 0.15, freq: 0.0110, speed: 0.64, phase: 3.1, fade: 0.44, alpha: 0.105 }
      ]
      var step = Math.max(6, Math.round(w / 96))
      for (var r = 0; r < ribbons.length; r++) {
        var rb = ribbons[r]
        var pts = []
        var minY = h
        var maxY = 0
        for (var x = 0; x <= w + step; x += step) {
          var y = h * rb.base + Math.sin(x * rb.freq + tt * rb.speed + rb.phase) * h * rb.amp + Math.sin(x * rb.freq * 2.3 - tt * rb.speed * 0.7 + rb.phase * 2) * h * rb.amp * 0.36
          y = Math.max(-h * 0.25, Math.min(h * 1.25, y))
          pts.push([x, y])
          if (y < minY) minY = y
          if (y > maxY) maxY = y
        }
        ctx.beginPath()
        ctx.moveTo(pts[0][0], pts[0][1])
        for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
        ctx.lineTo(w + step, h + 2)
        ctx.lineTo(0, h + 2)
        ctx.closePath()
        var lg = ctx.createLinearGradient(0, minY, 0, Math.max(maxY, minY + 1))
        lg.addColorStop(0, skinRgba(rb.c, rb.alpha * 1.35))
        lg.addColorStop(rb.fade, skinRgba(rb.c, rb.alpha * 0.5))
        lg.addColorStop(1, skinRgba(rb.c, 0))
        ctx.fillStyle = lg
        ctx.fill()
        ctx.beginPath()
        ctx.moveTo(pts[0][0], pts[0][1])
        for (var j = 1; j < pts.length; j++) ctx.lineTo(pts[j][0], pts[j][1])
        ctx.strokeStyle = skinRgba(rb.c, rb.alpha * 1.9)
        try { ctx.lineWidth = 1 } catch (e2) { /* ignore */ }
        ctx.stroke()
      }
      ctx.restore()
    }

    /** B 点阵星云：两团低亮星云 + 倾斜的椭圆星河 + 数百颗缓慢旋转 / 闪烁的粒子星点（无点阵网格、无扫描线、无进度竖线）。 */
    function drawMatrixSkin(ctx, w, h, t, fx) {
      ctx.clearRect(0, 0, w, h)
      if (!(w > 0) || !(h > 0)) return
      var c = matrixRgb(fx && fx.state)
      var lilac = [176, 152, 224]
      var running = !fx || fx.state === 'running'
      var tt = t * (running ? 1 : 0.18)
      var cx = w * (0.74 + 0.035 * Math.sin(tt * 0.055))
      var cy = h * (0.46 + 0.09 * Math.cos(tt * 0.047))
      var cr = Math.cos(-0.24)
      var sr = Math.sin(-0.24)
      var g0 = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(w * 0.24, h * 0.9))
      g0.addColorStop(0, skinRgba(c, 0.105))
      g0.addColorStop(0.55, skinRgba(c, 0.04))
      g0.addColorStop(1, skinRgba(c, 0))
      ctx.fillStyle = g0
      ctx.fillRect(0, 0, w, h)
      var cx2 = w * (0.2 + 0.04 * Math.cos(tt * 0.05))
      var cy2 = h * (0.64 + 0.1 * Math.sin(tt * 0.044))
      var g1 = ctx.createRadialGradient(cx2, cy2, 0, cx2, cy2, Math.max(w * 0.22, h * 0.84))
      g1.addColorStop(0, skinRgba(lilac, 0.075))
      g1.addColorStop(0.55, skinRgba(lilac, 0.03))
      g1.addColorStop(1, skinRgba(lilac, 0))
      ctx.fillStyle = g1
      ctx.fillRect(0, 0, w, h)
      ctx.save()
      try {
        ctx.translate(cx, cy)
        ctx.rotate(-0.24)
        ctx.lineWidth = 1
        ctx.strokeStyle = skinRgba(lilac, 0.07)
        ctx.beginPath()
        ctx.ellipse(0, 0, w * 0.17, h * 0.38, 0, 0, Math.PI * 2)
        ctx.stroke()
        ctx.strokeStyle = skinRgba(c, 0.055)
        ctx.beginPath()
        ctx.ellipse(0, 0, w * 0.29, h * 0.56, 0, 0, Math.PI * 2)
        ctx.stroke()
      } catch (e) { /* 个别画布实现不支持 ellipse 时跳过轨道线 */ }
      ctx.restore()
      var count = Math.max(160, Math.min(420, Math.round((w * h) / 1200)))
      var buckets = []
      for (var bi = 0; bi < 12; bi++) buckets.push([])
      for (var i = 0; i < count; i++) {
        var h1 = particleHash(i * 1.93 + 0.7)
        var h2 = particleHash(i * 3.17 + 4.1)
        var h3 = particleHash(i * 5.41 + 8.3)
        var h4 = particleHash(i * 7.23 + 1.9)
        var x, y
        if (h3 < 0.66) {
          var dir = i % 2 === 0 ? 1 : -1
          var ang = h4 * Math.PI * 2 + tt * (0.022 + h1 * 0.026) * dir + (i % 3) * 0.7
          var rr = Math.pow(h2, 0.62)
          var rx = w * (0.025 + 0.24 * rr)
          var ry = h * (0.06 + 0.42 * rr)
          var ox = Math.cos(ang) * rx
          var oy = Math.sin(ang) * ry
          x = cx + ox * cr - oy * sr
          y = cy + ox * sr + oy * cr
        } else {
          x = (h1 * w + tt * 2.2 * (0.35 + h4)) % w
          y = h2 * h
        }
        if (x < -3 || x > w + 3 || y < -3 || y > h + 3) continue
        var tw = running ? 0.78 + 0.22 * Math.sin(tt * (0.42 + h4 * 0.7) + i * 2.17) : 0.9
        var a = (0.22 + h3 * 0.34) * tw
        var level = Math.floor((a - 0.14) / 0.085)
        if (level < 0) level = 0
        if (level > 5) level = 5
        var color = i % 4 === 0 ? 1 : 0
        var arr = buckets[level * 2 + color]
        arr.push(x, y, h4 > 0.92 ? 2 : 1)
      }
      for (var k = 0; k < buckets.length; k++) {
        var bucket = buckets[k]
        if (!bucket.length) continue
        var col = k % 2 === 1 ? lilac : c
        var lv = Math.floor(k / 2)
        ctx.fillStyle = skinRgba(col, 0.16 + lv * 0.075)
        for (var p = 0; p < bucket.length; p += 3) ctx.fillRect(bucket[p], bucket[p + 1], bucket[p + 2], bucket[p + 2])
      }
    }

    /** 日蚀：暖曜石暗面 + 克制的金色日冕弧 + 稀疏余烬。 */
    function drawEclipseSkin(ctx, w, h, t, fx) {
      ctx.clearRect(0, 0, w, h)
      if (!(w > 0) || !(h > 0)) return
      var c = eclipseRgb(fx && fx.state)
      var running = !fx || fx.state === 'running'
      var tt = t * (running ? 1 : 0.16)
      var r = Math.max(22, Math.min(w * 0.16, h * 0.74))
      var cx = w * 0.85 + Math.sin(tt * 0.04) * w * 0.018
      var cy = h * 0.32 + Math.cos(tt * 0.035) * h * 0.13
      var halo = ctx.createRadialGradient(cx, cy, r * 0.8, cx, cy, r * 2.8)
      halo.addColorStop(0, skinRgba(c, 0.14))
      halo.addColorStop(0.35, skinRgba(c, 0.065))
      halo.addColorStop(0.68, skinRgba(c, 0.02))
      halo.addColorStop(1, skinRgba(c, 0))
      ctx.fillStyle = halo
      ctx.fillRect(0, 0, w, h)
      ctx.save()
      try {
        ctx.translate(cx, cy)
        ctx.rotate(-0.3 + 0.05 * Math.sin(tt * 0.05))
        for (var i = 0; i < 3; i++) {
          var rr = r * (1.025 + i * 0.055)
          ctx.beginPath()
          ctx.arc(0, 0, rr, Math.PI * (0.06 + i * 0.1), Math.PI * (1.45 - i * 0.12))
          ctx.strokeStyle = skinRgba(c, 0.22 - i * 0.055)
          ctx.lineWidth = i === 0 ? 1.3 : 0.9
          ctx.stroke()
        }
      } catch (e2) { /* ignore */ }
      ctx.restore()
      var dg = ctx.createRadialGradient(cx - r * 0.28, cy - r * 0.32, r * 0.06, cx, cy, r * 1.04)
      dg.addColorStop(0, 'rgba(12,9,7,.94)')
      dg.addColorStop(0.64, 'rgba(7,5,4,.97)')
      dg.addColorStop(0.94, 'rgba(4,3,2,.92)')
      dg.addColorStop(1, 'rgba(4,3,2,0)')
      ctx.fillStyle = dg
      ctx.beginPath()
      ctx.arc(cx, cy, r, 0, Math.PI * 2)
      ctx.fill()
      ctx.save()
      try {
        ctx.translate(cx, cy)
        ctx.rotate(-0.32)
        ctx.beginPath()
        ctx.arc(0, 0, r * 1.015, Math.PI * 0.70, Math.PI * 1.54)
        ctx.strokeStyle = skinRgba(c, 0.36)
        ctx.lineWidth = 1.2
        ctx.stroke()
      } catch (e3) { /* ignore */ }
      ctx.restore()
      for (var e = 0; e < 18; e++) {
        var a1 = particleHash(e * 2.31 + 1.7)
        var a2 = particleHash(e * 3.73 + 4.1)
        var a3 = particleHash(e * 5.17 + 7.9)
        var ex = w * (0.5 + a1 * 0.48) + Math.sin(tt * (0.06 + a3 * 0.07) + e) * w * 0.018
        var ey = h * (0.08 + a2 * 0.84) + Math.cos(tt * (0.05 + a3 * 0.06) + e * 1.3) * h * 0.06
        var tw = running ? 0.55 + 0.45 * Math.sin(tt * (0.22 + a3 * 0.35) + e * 2.1) : 0.8
        var ea = (0.06 + a3 * 0.13) * tw
        if (ea <= 0) continue
        ctx.fillStyle = skinRgba(c, ea)
        var es = a3 > 0.86 ? 2 : 1.2
        ctx.fillRect(ex, ey, es, es)
      }
    }

    /** 深海：两团深水微光 + 四条缓慢反向起伏的焦散线 + 上浮的浮游光点。 */
    function drawAbyssSkin(ctx, w, h, t, fx) {
      ctx.clearRect(0, 0, w, h)
      if (!(w > 0) || !(h > 0)) return
      var pal = abyssPalette(fx && fx.state)
      var running = !fx || fx.state === 'running'
      var tt = t * (running ? 1 : 0.16)
      for (var i = 0; i < 2; i++) {
        var ox = w * (i === 0 ? 0.14 + 0.04 * Math.sin(tt * 0.03) : 0.82 + 0.04 * Math.cos(tt * 0.034))
        var oy = h * (i === 0 ? 0.16 + 0.1 * Math.cos(tt * 0.027) : 0.86 + 0.1 * Math.sin(tt * 0.024))
        var rad = Math.max(w * 0.3, h * 0.95)
        var g = ctx.createRadialGradient(ox, oy, 0, ox, oy, rad)
        g.addColorStop(0, skinRgba(pal[i], 0.11))
        g.addColorStop(0.55, skinRgba(pal[i], 0.04))
        g.addColorStop(1, skinRgba(pal[i], 0))
        ctx.fillStyle = g
        ctx.fillRect(0, 0, w, h)
      }
      var step = Math.max(8, Math.round(w / 70))
      for (var b = 0; b < 4; b++) {
        var base = h * (0.46 + b * 0.15)
        var amp = h * (0.075 + (b % 2) * 0.04)
        var freq = 0.006 + b * 0.0013
        var speed = (b % 2 === 0 ? 1 : -1) * tt * (0.16 + b * 0.028)
        ctx.beginPath()
        for (var x = 0; x <= w + step; x += step) {
          var y = base + Math.sin(x * freq + speed + b * 1.7) * amp + Math.sin(x * freq * 2.1 - speed * 0.6 + b * 0.8) * amp * 0.25
          if (x === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = skinRgba(pal[b % 2], b === 0 ? 0.13 : (b === 1 ? 0.10 : 0.075))
        ctx.lineWidth = b === 0 ? 1.1 : 0.9
        ctx.stroke()
      }
      var n = Math.round(Math.max(24, Math.min(48, w / 22)))
      for (var p = 0; p < n; p++) {
        var h1 = particleHash(p * 2.63 + 1.1)
        var h2 = particleHash(p * 4.07 + 5.3)
        var h3 = particleHash(p * 6.19 + 2.7)
        var px = (h1 * w + Math.sin(tt * (0.07 + h3 * 0.05) + p) * w * 0.018) % w
        if (px < 0) px += w
        var py = ((h2 * h - tt * (1.3 + h3 * 3.2)) % h + h) % h
        var tw = running ? 0.55 + 0.45 * Math.sin(tt * (0.3 + h3 * 0.5) + p * 1.8) : 0.7
        ctx.fillStyle = skinRgba(p % 3 === 0 ? pal[1] : pal[0], (0.10 + h3 * 0.18) * tw)
        var sz = h3 > 0.84 ? 2 : 1
        ctx.fillRect(px, py, sz, sz)
      }
    }

    /** 夜莓：深梅子酒底色上的一层虚焦散景，柔、慢、低对比。 */
    function drawVelvetSkin(ctx, w, h, t, fx) {
      ctx.clearRect(0, 0, w, h)
      if (!(w > 0) || !(h > 0)) return
      var pal = velvetPalette(fx && fx.state)
      var running = !fx || fx.state === 'running'
      var tt = t * (running ? 1 : 0.16)
      for (var i = 0; i < 5; i++) {
        var h1 = particleHash(i * 2.17 + 0.8)
        var h2 = particleHash(i * 3.71 + 2.6)
        var h3 = particleHash(i * 5.33 + 6.1)
        var r = Math.max(14, h * (0.24 + h3 * 0.3))
        var x = w * (0.08 + h1 * 0.84) + Math.sin(tt * (0.03 + h2 * 0.03) + i * 1.7) * w * 0.035
        var y = h * (0.15 + h2 * 0.7) + Math.cos(tt * (0.035 + h3 * 0.025) + i * 1.1) * h * 0.12
        var col = pal[i % 3]
        var g = ctx.createRadialGradient(x, y, 0, x, y, r)
        g.addColorStop(0, skinRgba(col, 0.115))
        g.addColorStop(0.42, skinRgba(col, 0.055))
        g.addColorStop(0.8, skinRgba(col, 0.02))
        g.addColorStop(1, skinRgba(col, 0))
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.arc(x, y, r, 0, Math.PI * 2)
        ctx.fill()
        ctx.strokeStyle = skinRgba(col, 0.05)
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.arc(x, y, r * 0.82, 0, Math.PI * 2)
        ctx.stroke()
      }
      for (var s = 0; s < 14; s++) {
        var s1 = particleHash(s * 2.3 + 0.4)
        var s2 = particleHash(s * 4.7 + 3.9)
        var s3 = particleHash(s * 6.1 + 7.2)
        var sx = (s1 * w + tt * 0.8 * (0.3 + s2)) % w
        if (sx < 0) sx += w
        var sy = h * (0.08 + s2 * 0.84) + Math.sin(tt * (0.1 + s3 * 0.1) + s) * 3
        var tw = running ? 0.6 + 0.4 * Math.sin(tt * (0.25 + s3 * 0.35) + s * 1.9) : 0.8
        ctx.fillStyle = skinRgba(pal[2], (0.08 + s3 * 0.16) * tw)
        var ss = s3 > 0.88 ? 2 : 1
        ctx.fillRect(sx, sy, ss, ss)
      }
    }

    /** 青瓷：两团墨玉薄雾 + 四处沿边缘生长、极细的铜线开片 + 微尘。 */
    function drawCeladonSkin(ctx, w, h, t, fx) {
      ctx.clearRect(0, 0, w, h)
      if (!(w > 0) || !(h > 0)) return
      var pal = celadonPalette(fx && fx.state)
      var c = pal[0]
      var second = pal[1]
      var copper = pal[2]
      var running = !fx || fx.state === 'running'
      var tt = t * (running ? 1 : 0.16)
      for (var i = 0; i < 2; i++) {
        var ox = w * (i === 0 ? 0.15 : 0.82) + Math.sin(tt * 0.03 + i) * w * 0.04
        var oy = h * (i === 0 ? 0.25 : 0.72) + Math.cos(tt * 0.026 + i) * h * 0.08
        var rad = Math.max(w * 0.3, h * 0.9)
        var g = ctx.createRadialGradient(ox, oy, 0, ox, oy, rad)
        g.addColorStop(0, skinRgba(i === 0 ? c : second, i === 0 ? 0.10 : 0.085))
        g.addColorStop(0.55, skinRgba(i === 0 ? c : second, 0.035))
        g.addColorStop(1, skinRgba(i === 0 ? c : second, 0))
        ctx.fillStyle = g
        ctx.fillRect(0, 0, w, h)
      }
      var seeds = [
        [0.03, 0.20, 0.55, 0.044],
        [0.97, 0.12, 2.65, 0.038],
        [0.90, 0.90, 3.88, 0.040],
        [0.08, 0.88, 5.30, 0.045]
      ]
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      for (var s = 0; s < seeds.length; s++) {
        var seed = seeds[s]
        var x = seed[0] * w
        var y = seed[1] * h
        var ang = seed[2]
        ctx.beginPath()
        ctx.moveTo(x, y)
        for (var k = 0; k < 6; k++) {
          ang += (particleHash(s * 19.1 + k * 4.3) - 0.5) * 1.15
          var len = Math.min(w, h) * (seed[3] * (0.55 + particleHash(s * 11.3 + k * 2.9) * 0.7)) + 3
          var nx = x + Math.cos(ang) * len
          var ny = y + Math.sin(ang) * len
          ctx.lineTo(nx, ny)
          if (k < 4 && particleHash(s * 7.7 + k * 5.1) > 0.42) {
            var dir = particleHash(s * 13.7 + k * 1.7) > 0.5 ? 1 : -1
            var bang = ang + dir * (0.52 + particleHash(s * 2.9 + k * 1.3) * 0.42)
            var blen = len * (0.5 + particleHash(s * 5.3 + k * 3.1) * 0.35)
            ctx.moveTo(nx, ny)
            ctx.lineTo(nx + Math.cos(bang) * blen, ny + Math.sin(bang) * blen)
            ctx.moveTo(nx, ny)
          }
          x = nx
          y = ny
        }
        var breathe = running ? 0.88 + 0.12 * Math.sin(tt * 0.3 + s * 1.6) : 0.9
        ctx.strokeStyle = skinRgba(copper, (0.09 + particleHash(s * 3.3 + 1) * 0.065) * breathe)
        ctx.lineWidth = 0.9
        ctx.stroke()
      }
      for (var p = 0; p < 16; p++) {
        var p1 = particleHash(p * 2.9 + 1.3)
        var p2 = particleHash(p * 4.3 + 6.8)
        var p3 = particleHash(p * 6.7 + 2.2)
        var px = p1 * w + Math.sin(tt * (0.09 + p3 * 0.08) + p) * w * 0.02
        var py = p2 * h + Math.cos(tt * (0.08 + p3 * 0.07) + p * 1.4) * h * 0.06
        var tw = running ? 0.6 + 0.4 * Math.sin(tt * (0.22 + p3 * 0.3) + p * 1.7) : 0.7
        ctx.fillStyle = skinRgba(p % 3 === 0 ? copper : c, (0.07 + p3 * 0.14) * tw)
        ctx.fillRect(px, py, 1, 1)
      }
    }

    function TurnEndTail(props) {
      var sid = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      var turnNo = props && props.turn && typeof props.turn.turn === 'number' ? props.turn.turn : null
      var sData = React.useState(null), data = sData[0], setData = sData[1]
      var sBusy = React.useState(''), busy = sBusy[0], setBusy = sBusy[1]
      var sErr = React.useState(''), ctlErr = sErr[0], setCtlErr = sErr[1]
      var sReload = React.useState(0), reload = sReload[0], setReload = sReload[1]
      var sResumed = React.useState(false), resumed = sResumed[0], setResumed = sResumed[1]
      var sLive = React.useState(null), liveSnap = sLive[0], setLive = sLive[1]
      var sFontPrefs = React.useState(loadPrefs), fontPrefs = sFontPrefs[0], setFontPrefs = sFontPrefs[1]
      var aliveRef = React.useRef(true)
      var key = sid + '|' + (turnNo == null ? '' : turnNo)
      var keyRef = React.useRef('')
      React.useEffect(function () {
        aliveRef.current = true
        return function () { aliveRef.current = false }
      }, [])
      // 进度条里改了全插件字体偏好时，已经渲染的轮末提示条也要同步更新。
      React.useEffect(function () {
        var active = true
        function onPrefs(next) {
          if (active && next && typeof next === 'object') setFontPrefs(next)
        }
        prefListeners.push(onPrefs)
        return function () {
          active = false
          var i = prefListeners.indexOf(onPrefs)
          if (i >= 0) prefListeners.splice(i, 1)
        }
      }, [])
      // 订阅同一会话的实时快照（由 dock 的 /live·/stream 广播）；没有 dock 时退回只靠本轮小结。
      React.useEffect(function () {
        if (!sid || turnNo == null) { setLive(null); return undefined }
        var cur = liveSnapshot(sid)
        if (cur) setLive(cur)
        return subscribeLive(sid, function (snap) { if (aliveRef.current) setLive(snap) })
      }, [sid, turnNo])
      React.useEffect(function () {
        if (!sid || turnNo == null) { setData(null); return undefined }
        var alive = true
        if (keyRef.current !== key) { setCtlErr(''); setBusy(''); setResumed(false) }
        keyRef.current = key
        fetch(apiUrl('/turn?sessionId=' + encodeURIComponent(sid) + '&turn=' + encodeURIComponent(String(turnNo))), { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status)
            return res.json()
          })
          .then(function (d) {
            if (!alive || keyRef.current !== key) return
            if (d && d.ok === true && d.found && d.summary) setData({ key: key, summary: d.summary, control: d.control && typeof d.control === 'object' ? d.control : null })
          })
          .catch(function () { /* 提示条拉不到不影响对话本身 */ })
        return function () { alive = false }
      }, [key, sid, turnNo, reload])
      if (!data || data.key !== key) return null
      var live = data.summary
      if (!live || !live.state || live.state === 'empty') return null
      // 已被继续 / 后续轮次取代：本轮的旧错误/暂停提示条立即退场，不再滞留在对话流里。
      // 判定依据：本轮在插件里点过继续并成功；或会话最新实况已经在跑（轮次 >= 本轮），或已推进到更大轮次。
      var snap = liveSnap && liveSnap.sid === sid ? liveSnap : null
      var snapTurn = snap && typeof snap.turnNo === 'number' ? snap.turnNo : null
      var liveNow = snap && snap.state ? liveNormalize(snap.state) : ''
      var superseded = resumed || !!(snap && (
        (snap.state === 'running' && (snapTurn == null || snapTurn >= turnNo))
        || (snapTurn != null && snapTurn > turnNo)))
      if (superseded) return null
      var st = liveNormalize(live.state)
      var bad = liveBad(st)
      if (st === 'running') return null
      var diag = diagOf(live)
      var control = data.control
      // /turn 的 control 只反映第 N 轮自身；会话当前是否在跑必须以实时快照为准（否则会留下陈旧布尔值）。
      var continueState = bad || st === 'stopped' || st === 'terminated'
      var canContinue = !!(control && control.canControl !== false && continueState && (snap ? liveNow !== '' && liveNow !== 'running' : control.canContinue))
      var waitingOtherRun = liveNow === 'running' || (!snap && !!(control && control.canControl !== false && bad && control.canContinue === false))
      var contLabel = diag && diag.retryable ? '重试并继续' : '继续'
      var titles = { delivered: '本轮已交付', done: '本轮已交付', ended: '本轮任务结束', idle: '本轮任务结束', failed: '本轮任务出错', interrupted: '本轮已中断', truncated: '本轮输出截断', stopped: '本轮已暂停', terminated: '本轮已终止' }
      var parts = []
      var dur = liveDurationText(live.turnDurationMs)
      if (dur) parts.push('用时 ' + dur)
      if (live.turnToolCalls) parts.push('工具调用 ' + live.turnToolCalls + ' 次')
      if (live.todoTotal) parts.push('待办 ' + (live.todoDone || 0) + '/' + live.todoTotal)
      if (live.turnDeliverables) parts.push('产物 ' + live.turnDeliverables + ' 个')
      if (live.endError) parts.push(live.endError)
      var hint = st === 'delivered' || st === 'done' ? '本轮交付已完成'
        : (waitingOtherRun ? '会话已恢复运行：等待本轮完成即可'
        : (diag && diag.retryable ? '可重试：点「重试并继续」，或直接发消息'
          : st === 'stopped' ? '已暂停：点「继续」从断点接着做'
            : st === 'terminated' ? '已终止：点「继续」可接着做'
              : bad ? '需要处理：按结论处理后点「继续」，或直接发消息' : '接着回复即可开始下一轮'))
      function onContinue() {
        if (!sid || busy) return
        setBusy('continue')
        setCtlErr('')
        postControl(sid, 'continue').then(function (r) {
          if (!aliveRef.current) return
          setBusy('')
          if (r.ok) { setResumed(true); setReload(reload + 1); return }
          setCtlErr(controlErrorText(r))
        })
      }
      return h('div', { className: cx('pd-turn-end', bad && 'pd-turn-end-bad', st === 'stopped' && 'pd-turn-end-hold', st === 'terminated' && 'pd-turn-end-mute'), role: 'status', 'data-turn': String(turnNo), 'data-state': st || '', 'data-pd-font-size': fontPrefs.fontSize || 'md', 'data-pd-font-weight': fontPrefs.fontWeight || 'auto' },
        h('span', { className: 'pd-turn-end-glyph' }, liveGlyph(st)),
        h('span', { className: 'pd-turn-end-title' }, titles[st] || '本轮任务结束'),
        diag ? h('span', { className: 'pd-turn-end-code', 'data-diag-code': diag.code || '' }, diag.code || 'UNKNOWN') : null,
        h('span', null, '第 ' + (live.turnNo || turnNo) + ' 轮'),
        parts.map(function (p, i) { return h('span', { key: i, className: 'pd-turn-end-sep' }, '· ' + p) }),
        diag ? h('span', { className: 'pd-turn-end-concl', 'data-diag-kind': diag.kind || '' },
          h('span', { className: 'pd-dock-diag-key' }, '原因'),
          (diag.cause || diag.title || '') + '；',
          h('span', { className: 'pd-dock-diag-key' }, '结论'),
          (diag.conclusion || '') + (diag.verdict ? '（' + diag.verdict + '）' : '')) : null,
        h('span', { className: 'pd-turn-end-hint' }, hint),
        canContinue ? h('button', {
          type: 'button',
          className: 'pd-turn-end-btn',
          'data-control': 'continue',
          disabled: !!busy,
          title: '无需在会话里输入命令：插件通过宿主公开接口从断点继续这一轮（可重试错误走原生重试，其余续写）',
          onClick: onContinue
        }, busy === 'continue' ? '继续中…' : contLabel) : null,
        ctlErr ? h('span', { className: 'pd-turn-end-err', role: 'alert' }, ctlErr) : null
      )
    }

    function dockStateText(live, state) {
      if (live && live.stateLabel) return live.stateLabel
      var map = { running: '进行中', delivered: '本轮已交付', done: '本轮已交付', ended: '本轮结束', failed: '本轮失败', interrupted: '已中断', truncated: '输出截断', stopped: '已暂停', terminated: '已终止', empty: '等待开始' }
      return map[state] || (state ? state : '进行中')
    }

    var DOCK_STAGES = [
      ['understanding', '需求分析'],
      ['planning', '方案设计'],
      ['coding', '编码实现'],
      ['testing', '测试验证'],
      ['reviewing', '代码审查'],
      ['delivering', '发布交付']
    ]

    function dockClip(text, max) {
      var str = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
      return str.length > max ? str.slice(0, Math.max(1, max - 1)) + '…' : str
    }

    /** 用户本地时钟 HH:mm（输入 ISO 字符串；无效返回空串）。 */
    function dockClock(iso) {
      var ms = iso ? Date.parse(iso) : NaN
      if (!isFinite(ms)) return ''
      var d = new Date(ms)
      var hh = String(d.getHours())
      var mm = String(d.getMinutes())
      return (hh.length < 2 ? '0' + hh : hh) + ':' + (mm.length < 2 ? '0' + mm : mm)
    }

    /**
     * 本轮进展线：
     * 1. 服务端给了 line.nodes（新版本）→ 直接用：plan=本轮待办计划节点、adhoc=无计划任务两点线；
     * 2. 旧服务端兜底：本轮有待办（live.todos）→ 按待办排成计划节点；否则按「无计划任务」两点线。
     */
    function dockLine(live, state) {
      if (live && live.line && typeof live.line === 'object' && Array.isArray(live.line.nodes) && live.line.nodes.length) {
        var line = live.line
        return {
          kind: typeof line.kind === 'string' && line.kind ? line.kind : 'plan',
          kindLabel: typeof line.kindLabel === 'string' ? line.kindLabel : '',
          note: typeof line.note === 'string' ? line.note : '',
          nodes: line.nodes.map(function (n, idx) {
            var rawState = n && n.state
            return {
              key: (n && n.key) || ('node-' + idx),
              label: String((n && (n.label || n.title)) || ''),
              title: String((n && (n.title || n.label)) || ''),
              state: rawState === 'done' || rawState === 'current' ? rawState : 'pending',
              etaAt: n && typeof n.etaAt === 'string' ? n.etaAt : '',
              finishedAt: n && typeof n.finishedAt === 'string' ? n.finishedAt : ''
            }
          })
        }
      }
      var running = state === 'running'
      var finished = state === 'ended' || state === 'delivered' || state === 'done'
      if (live && Array.isArray(live.todos) && live.todos.length) {
        var sawCurrent = false
        var todos = live.todos.map(function (t, idx) {
          var raw = t && t.status
          var st = raw === 'completed' ? 'done' : raw === 'in_progress' ? 'current' : 'pending'
          if (running && st === 'pending' && !sawCurrent) st = 'current'
          if (st === 'current') sawCurrent = true
          var content = (t && (t.content || t.title || t.text)) || ''
          return { key: 'todo-' + (idx + 1), label: dockClip(content, 24), title: dockClip(content, 80), state: st, etaAt: '', finishedAt: '' }
        })
        return { kind: 'plan', kindLabel: '按任务计划', note: '', nodes: todos }
      }
      return {
        kind: 'adhoc',
        kindLabel: '无计划任务',
        note: '本轮没有待办或计划步骤：这是无计划任务，不套用工程阶段，只显示实际开始与结束。',
        nodes: [
          { key: 'act', label: '开始处理', title: '本轮开始处理（没有待办或计划步骤）', state: state === 'empty' ? 'pending' : finished ? 'done' : 'current', etaAt: '', finishedAt: '' },
          { key: 'done', label: '完成回复', title: '本轮结束并给出回复', state: finished ? 'done' : 'pending', etaAt: '', finishedAt: '' }
        ]
      }
    }

    /** 节点时间注记：已完成 → 实际完成时刻 HH:mm；运行中未完成且有预计时刻 → 预计 HH:mm。 */
    function dockNodeTime(node, running) {
      if (!node) return ''
      if (node.state === 'done') {
        var doneHhmm = dockClock(node.finishedAt)
        return doneHhmm ? '完成 ' + doneHhmm : ''
      }
      if (!running) return ''
      var etaHhmm = dockClock(node.etaAt)
      return etaHhmm ? '预计 ' + etaHhmm : ''
    }

    var DOCK_STAGE_MINUTES = { understanding: 3, planning: 6, coding: 15, testing: 10, reviewing: 8, delivering: 5 }

    function dockEtaText(etaMs) {
      if (etaMs <= 0) return '即将完成'
      if (etaMs < 60000) return '预计不到 1 分钟'
      var min = Math.round(etaMs / 60000)
      if (min < 60) return '预计还需约 ' + Math.max(1, min) + ' 分钟'
      var hr = Math.floor(min / 60)
      var m = min % 60
      return '预计还需约 ' + hr + ' 小时' + (m ? ' ' + m + ' 分钟' : '')
    }

    /** 任务复杂度标签（来自服务端 live.complexity；旧服务端没有就不显示）。 */
    function dockComplexity(live) {
      if (!live || !live.complexity || typeof live.complexity !== 'object') return null
      var c = live.complexity
      var key = c.key === 'light' || c.key === 'moderate' || c.key === 'complex' || c.key === 'heavy' ? c.key : 'moderate'
      var label = typeof c.label === 'string' && c.label ? c.label : '中等'
      var factors = []
      if (Array.isArray(c.factors)) {
        for (var i = 0; i < c.factors.length; i++) factors.push(String(c.factors[i]))
      }
      return {
        key: key,
        label: label,
        title: '任务复杂度：' + label + (factors.length ? '（' + factors.join('；') + '）' : '（暂无明显复杂信号）')
      }
    }

    /** 预计时间 + 本轮已用时长。ETA 只在本轮运行中有意义；已结束只展示本轮实际用时。 */
    /** 服务端给了 etaText 就直接用（含历史轮次均值）；没给（例如服务端模块还没重载）时，按本轮已有字段兜底估算。 */
    function dockTiming(live, state) {
      var out = { eta: '', etaTitle: '', elapsed: '' }
      if (!live) return out
      var startedMs = live.turnStartedAt ? Date.parse(live.turnStartedAt) : NaN
      var liveElapsed = isFinite(startedMs) && state === 'running' ? Math.max(0, Date.now() - startedMs) : null
      if (live.turnElapsedText) out.elapsed = String(live.turnElapsedText)
      else if (liveElapsed != null) {
        var sec = Math.round(liveElapsed / 1000)
        out.elapsed = sec < 60 ? sec + ' 秒' : (Math.floor(sec / 60) + ' 分' + (sec % 60 ? ' ' + (sec % 60) + ' 秒' : ''))
      }
      if (state !== 'running') return out
      if (live.etaText) {
        out.eta = String(live.etaText)
        out.etaTitle = live.etaBasisLabel ? String(live.etaBasisLabel) : '按本轮进度与历史用时估算'
        return out
      }
      var elapsedMs = liveElapsed != null ? liveElapsed : (typeof live.turnElapsedMs === 'number' ? live.turnElapsedMs : null)
      if (elapsedMs == null) return out
      var etaMs = null
      var basisLabel = ''
      var pct = typeof live.percent === 'number' ? live.percent : 0
      if (live.progressBasis === 'todo' && live.todoTotal > 0 && elapsedMs >= 2000) {
        var ratio = Math.min(0.95, Math.max(0.08, pct / 100))
        etaMs = elapsedMs * (1 - ratio) / ratio
        basisLabel = '按本轮待办完成度推算'
      } else if (DOCK_STAGE_MINUTES[live.phase]) {
        var mult = live.complexity && typeof live.complexity.multiplier === 'number' && live.complexity.multiplier > 0 ? live.complexity.multiplier : 1
        etaMs = DOCK_STAGE_MINUTES[live.phase] * 60000 * mult - elapsedMs
        basisLabel = '按阶段经验值粗估' + (mult !== 1 && live.complexity && live.complexity.label ? '（任务复杂度：' + live.complexity.label + '）' : '') + '（服务重载后会结合历史轮次用时）'
      }
      if (etaMs == null) return out
      out.eta = etaMs <= 0 ? '已超出估算用时，即将完成' : dockEtaText(Math.round(etaMs / 5000) * 5000)
      out.etaTitle = basisLabel
      return out
    }

    // -----------------------------------------------------------------------
    // 前沿遥测辅助：token 紧凑格式、置信度文案、进展摘要（复制给同事/贴到交付说明）。
    // 数据全部来自服务端 summarizeActivity 的 telemetry / health / pace / agents，前端不编造。
    // -----------------------------------------------------------------------
    var ETA_CONFIDENCE_LABELS = { high: '高', medium: '中', low: '低' }
    var PACE_TREND_LABELS = { faster: '加快', slower: '放缓', steady: '平稳' }

    function fmtTokens(n) {
      var v = Number(n)
      if (!isFinite(v) || v <= 0) return '0'
      if (v >= 1000000) return (Math.round((v / 1000000) * 10) / 10) + 'M'
      if (v >= 1000) return (Math.round((v / 1000) * 10) / 10) + 'k'
      return String(Math.round(v))
    }

    function fmtRate(rate) {
      var v = Number(rate)
      if (!isFinite(v)) return ''
      return Math.round(Math.max(0, Math.min(1, v)) * 100) + '%'
    }

    function fmtSpan(ms) {
      var total = Math.max(0, Math.round(Number(ms) / 1000))
      if (!isFinite(total)) return ''
      if (total < 60) return total + ' 秒'
      var m = Math.floor(total / 60)
      var s = total % 60
      return s ? m + ' 分 ' + s + ' 秒' : m + ' 分钟'
    }

    function etaConfidenceLabel(live) {
      var key = live && typeof live.etaConfidence === 'string' ? live.etaConfidence : ''
      return ETA_CONFIDENCE_LABELS[key] || ''
    }

    /** 由当前画面拼出可复制的纯文本进展摘要（标题 / 状态 / 百分比 / ETA / 清单 / 遥测 / 健康提醒）。 */
    function buildProgressText(info) {
      var out = []
      var head = '【' + (info.title || '未命名任务') + '】' + (info.stateText || '') + ' · ' + info.percent + '%'
      if (info.etaText) head += ' · ' + info.etaText
      out.push(head)
      var nodes = info.line && Array.isArray(info.line.nodes) ? info.line.nodes : []
      if (nodes.length) {
        out.push('进展：' + nodes.map(function (n) {
          var mark = n.state === 'done' ? '[完成] ' : n.state === 'current' ? '[进行中] ' : '[待办] '
          return mark + (n.label || n.title || '')
        }).join(' → '))
      }
      var t = info.telemetry
      if (t && t.tokens) {
        var parts = ['输出 ' + fmtTokens(t.tokens.output) + ' tok', '输入 ' + fmtTokens(t.tokens.input) + ' tok']
        if (t.cacheHitRate != null) parts.push('缓存命中 ' + fmtRate(t.cacheHitRate))
        if (t.tools) parts.push('工具 ' + t.tools.calls + ' 次' + (t.tools.errors ? '（失败 ' + t.tools.errors + '）' : ''))
        if (t.code && (t.code.linesAdded || t.code.linesRemoved)) parts.push('改动 +' + (t.code.linesAdded || 0) + ' / -' + (t.code.linesRemoved || 0) + ' 行')
        out.push('遥测：' + parts.join('，'))
      }
      var h = info.health
      if (h && Array.isArray(h.signals) && h.signals.length) {
        out.push('提醒：' + h.signals.map(function (s) { return s.label + (s.detail ? '（' + s.detail + '）' : '') }).join('；'))
      }
      var ags = Array.isArray(info.agents) ? info.agents : []
      if (ags.length) {
        out.push('子智能体：' + ags.map(function (a) { return (a.label || '子智能体') + ' ' + clampPct(a.percent) + '%' + (a.active ? '（进行中）' : '') }).join('，'))
      }
      return out.join('\n')
    }

    // -----------------------------------------------------------------------
    // DSH 会话进度插件：进度条挂在对话页输入区上方（conversation.input.dock）。
    // 只读本插件的 /stream（SSE 实时推送，失败自动回落 /live 轮询）：真实会话的本轮实况。
    // 不写状态、不导入任务、不调用任何其他插件。
    // -----------------------------------------------------------------------
    function SessionProgressDock(props) {
      var sid = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      var sData = React.useState(null), data = sData[0], setData = sData[1]
      var sPrefs = React.useState(loadPrefs), prefs = sPrefs[0], setPrefs = sPrefs[1]
      var sSettings = React.useState(false), settingsOpen = sSettings[0], setSettingsOpen = sSettings[1]
      var sExpanded = React.useState(false), listExpanded = sExpanded[0], setListExpanded = sExpanded[1]
      var sCollapsed = React.useState(prefs.collapsed === true), collapsed = sCollapsed[0], setCollapsed = sCollapsed[1]
      var sCopied = React.useState(false), copied = sCopied[0], setCopied = sCopied[1]
      var sControl = React.useState(null), control = sControl[0], setControl = sControl[1]
      var sCtlBusy = React.useState(''), ctlBusy = sCtlBusy[0], setCtlBusy = sCtlBusy[1]
      var sCtlErr = React.useState(''), ctlErr = sCtlErr[0], setCtlErr = sCtlErr[1]
      var sGoalEditing = React.useState(false), goalEditing = sGoalEditing[0], setGoalEditing = sGoalEditing[1]
      var sGoalDraft = React.useState(''), goalDraft = sGoalDraft[0], setGoalDraft = sGoalDraft[1]
      var sGoalRounds = React.useState(''), goalRounds = sGoalRounds[0], setGoalRounds = sGoalRounds[1]
      var sGoalBusy = React.useState(''), goalBusy = sGoalBusy[0], setGoalBusy = sGoalBusy[1]
      var sGoalErr = React.useState(''), goalErr = sGoalErr[0], setGoalErr = sGoalErr[1]
      var sGoalOpen = React.useState(false), goalOpen = sGoalOpen[0], setGoalOpen = sGoalOpen[1]
      var sGoalMenu = React.useState(''), goalMenu = sGoalMenu[0], setGoalMenu = sGoalMenu[1]
      var aliveRef = React.useRef(true)
      var refreshRef = React.useRef(null)
      var ctlErrTimer = React.useRef(null)
      var copyTimer = React.useRef(null)
      var fxRef = React.useRef(null)
      var dockRef = React.useRef(null)
      var fxCtlRef = React.useRef(null)
      var fxStateRef = React.useRef({})
      var goalErrTimer = React.useRef(null)
      var goalArmTimer = React.useRef(null)
      var goalNumRef = React.useRef(null)
      var goalTaRef = React.useRef(null)
      var goalMoreRef = React.useRef(null)
      var goalFocusRef = React.useRef('text')
      var goalResumeRef = React.useRef(false)
      var themeKey0 = prefs.theme || 'auto'
      var skin0 = CANVAS_SKINS[themeKey0] === true ? themeKey0 : ''
      var fxLive0 = data && data.sid === sid && data.live && typeof data.live === 'object' ? data.live : null
      var fxActive0 = !!(skin0 && fxLive0 && fxLive0.state && fxLive0.state !== 'empty')
      var fxSig0 = fxActive0 ? String(fxLive0.state || '') + '|' + String(fxLive0.percent == null ? '' : fxLive0.percent) : ''
      var goalObj0 = sid && data && data.sid === sid && data.goal && typeof data.goal === 'object' ? data.goal : null
      var goalId0 = goalObj0 && goalObj0.id ? String(goalObj0.id) : ''
      var goalOn0 = !!(goalObj0 && String(goalObj0.phase || '') !== 'complete') && prefs.takeoverGoal !== false

      React.useEffect(function () {
        return function () {
          if (copyTimer.current) { clearTimeout(copyTimer.current); copyTimer.current = null }
          if (ctlErrTimer.current) { clearTimeout(ctlErrTimer.current); ctlErrTimer.current = null }
          if (goalErrTimer.current) { clearTimeout(goalErrTimer.current); goalErrTimer.current = null }
          if (goalArmTimer.current) { clearTimeout(goalArmTimer.current); goalArmTimer.current = null }
        }
      }, [])

      // 切换目标（新建 / 清除后重建）时，重置目标带的本地编辑、展开、菜单与清除确认状态。
      React.useEffect(function () {
        setGoalEditing(false)
        setGoalErr('')
        setGoalOpen(false)
        setGoalMenu('')
        goalResumeRef.current = false
        if (goalArmTimer.current) { clearTimeout(goalArmTimer.current); goalArmTimer.current = null }
      }, [goalId0, goalOn0])

      // 编辑态打开后把焦点交给对应输入框：编辑目标… → 目标内容；调高轮次 / 调整最大轮次… → 最大轮次。
      React.useEffect(function () {
        if (!goalEditing) return
        var el = goalFocusRef.current === 'rounds' ? goalNumRef.current : goalTaRef.current
        if (el && typeof el.focus === 'function') { try { el.focus() } catch (e) { /* ignore */ } }
      }, [goalEditing])

      // 更多菜单贴着 ⋯ 按钮定位：开菜单与调整窗口尺寸时按真实布局写 CSS 变量。
      // 目标带在窄容器换行后会变高，固定 top:46px 会压住第二行（轮次/按钮），所以必须量一次按钮位置。
      React.useEffect(function () {
        if (!goalMenu || goalEditing) return undefined
        placeGoalMenu()
        var w = typeof window !== 'undefined' ? window : null
        if (!w || typeof w.addEventListener !== 'function') return undefined
        function onGoalMenuResize() { placeGoalMenu() }
        w.addEventListener('resize', onGoalMenuResize)
        return function () { if (typeof w.removeEventListener === 'function') w.removeEventListener('resize', onGoalMenuResize) }
      }, [goalMenu, goalEditing])

      // ---- 动效皮肤画布：只在 aurora / matrix 且进度条可见时启动；卸载、切皮肤或进度条隐藏时全部清理 ----
      React.useEffect(function () {
        if (!fxActive0 || !skin0) return undefined
        var skin = skin0
        var canvas = fxRef.current
        if (!canvas || typeof canvas.getContext !== 'function') return undefined
        var ctx = null
        try { ctx = canvas.getContext('2d') } catch (e) { ctx = null }
        if (!ctx) return undefined
        var disposed = false
        var acc = 0
        var t0 = 0.6
        var size = { w: 0, h: 0 }
        var sizeDirty = true
        function measure() {
          if (!sizeDirty && size.w > 0 && size.h > 0) return
          sizeDirty = false
          var w = 0
          var h = 0
          try {
            if (typeof canvas.getBoundingClientRect === 'function') {
              var rect = canvas.getBoundingClientRect()
              if (rect) { w = rect.width || 0; h = rect.height || 0 }
            }
          } catch (e) { /* ignore */ }
          if (!w) w = canvas.clientWidth || canvas.offsetWidth || 640
          if (!h) h = canvas.clientHeight || canvas.offsetHeight || 96
          w = Math.max(1, Math.round(w))
          h = Math.max(1, Math.round(h))
          var dpr = 1
          try { dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1) } catch (e) { dpr = 1 }
          var pw = Math.round(w * dpr)
          var ph = Math.round(h * dpr)
          if (size.w !== w || size.h !== h || canvas.width !== pw || canvas.height !== ph) {
            size.w = w
            size.h = h
            canvas.width = pw
            canvas.height = ph
          }
          try { if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0) } catch (e) { /* ignore */ }
        }
        function paint() {
          if (disposed) return
          measure()
          if (skin === 'aurora') drawAuroraSkin(ctx, size.w, size.h, t0, fxStateRef.current)
          else if (skin === 'matrix') drawMatrixSkin(ctx, size.w, size.h, t0, fxStateRef.current)
          else if (skin === 'eclipse') drawEclipseSkin(ctx, size.w, size.h, t0, fxStateRef.current)
          else if (skin === 'abyss') drawAbyssSkin(ctx, size.w, size.h, t0, fxStateRef.current)
          else if (skin === 'velvet') drawVelvetSkin(ctx, size.w, size.h, t0, fxStateRef.current)
          else if (skin === 'celadon') drawCeladonSkin(ctx, size.w, size.h, t0, fxStateRef.current)
        }
        var reduced = false
        try {
          reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
        } catch (e) { reduced = false }
        var ro = null
        var io = null
        var unregister = null
        paint()
        fxCtlRef.current = { redraw: function () { if (!disposed) paint() } }
        if (!reduced && fxGetRaf()) {
          // 注册到模块级共享调度器：多个进度条共用同一个 rAF；页面隐藏自动停帧；离屏画布跳过绘制。
          var job = {
            dead: false,
            onScreen: true,
            step: function (now, dt) {
              if (disposed) return
              acc += dt
              if (acc >= 0.033) {
                t0 += acc
                acc = 0
                paint()
              }
            }
          }
          unregister = fxRegisterJob(job)
          if (typeof IntersectionObserver === 'function') {
            try {
              io = new IntersectionObserver(function (entries) {
                var entry = entries && entries.length ? entries[entries.length - 1] : null
                job.onScreen = !!(entry && entry.isIntersecting !== false)
                if (job.onScreen && !disposed) fxSchedule()
              })
              io.observe(canvas)
            } catch (e) { io = null }
          }
        }
        if (typeof ResizeObserver === 'function') {
          try { ro = new ResizeObserver(function () { sizeDirty = true; paint() }); ro.observe(canvas) } catch (e) { ro = null }
        }
        function onResize() { sizeDirty = true; paint() }
        try {
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('resize', onResize)
        } catch (e) { /* ignore */ }
        return function () {
          disposed = true
          fxCtlRef.current = null
          if (unregister) unregister()
          try { if (io && typeof io.disconnect === 'function') io.disconnect() } catch (e) { /* ignore */ }
          try { if (ro && typeof ro.disconnect === 'function') ro.disconnect() } catch (e) { /* ignore */ }
          try {
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('resize', onResize)
          } catch (e) { /* ignore */ }
        }
      }, [fxActive0, skin0])

      // 实况状态 / 百分比变化时让画布立刻重绘一帧（减少动效模式下没有动画循环，靠它更新静态画面）。
      React.useEffect(function () {
        var ctl = fxCtlRef.current
        if (ctl && typeof ctl.redraw === 'function') ctl.redraw()
      }, [fxSig0])

      React.useEffect(function () {
        if (!sid) { setData(null); return undefined }
        var alive = true
        aliveRef.current = true
        var inFlight = false
        var stream = null
        var streamOk = false
        var streamFails = 0
        var retryTimer = null
        var finished = false

        function accept(d) {
          if (!alive) return
          var ok = !!(d && d.ok === true)
          publishLive(sid, ok ? d : null)
          if (!ok) { setData({ sid: sid, live: null, title: '', control: null, goal: null }); setControl(null); return }
          setData({
            sid: sid,
            live: d.live && typeof d.live === 'object' ? d.live : null,
            title: typeof d.title === 'string' ? d.title : '',
            control: d.control && typeof d.control === 'object' ? d.control : null,
            goal: d.goal && typeof d.goal === 'object' ? d.goal : null
          })
          setControl(d.control && typeof d.control === 'object' ? d.control : null)
        }

        function readLive(force) {
          return fetch(apiUrl('/live?sessionId=' + encodeURIComponent(sid)), { credentials: 'same-origin', headers: { accept: 'application/json' } })
            .then(function (res) {
              if (!res.ok) throw new Error('HTTP ' + res.status)
              return res.json()
            })
            .then(function (d) {
              if (!alive || (streamOk && !force)) return
              accept(d)
            })
        }
        // 控制动作成功后立即拉一次最新实况，不等 SSE 下一个 tick；失败静默（SSE/轮询会兜底）。
        refreshRef.current = function () { return readLive(true).catch(function () { /* ignore */ }) }

        function tick() {
          if (inFlight) return
          if (streamOk) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          inFlight = true
          readLive().catch(function () { /* 网络抖动保留上一次画面 */ }).then(function () { inFlight = false })
        }

        function closeStream() {
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
          if (stream) { try { stream.close() } catch (e) { /* ignore */ } stream = null }
          streamOk = false
        }

        // 实时推送：优先用 EventSource 订阅 /stream；连接失败或出错时自动回落到 /live 轮询，
        // 并在后台定时重试（最多 3 次，之后安静回落地轮询，不打扰用户）。
        function openStream() {
          if (finished || typeof EventSource !== 'function') return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          closeStream()
          try {
            stream = new EventSource(apiUrl('/stream?sessionId=' + encodeURIComponent(sid)))
          } catch (e) { stream = null; return }
          stream.addEventListener('live', function (ev) {
            if (!alive) return
            try {
              var d = JSON.parse(ev.data)
              if (d && d.ok === true) {
                streamOk = true
                streamFails = 0
                accept(d)
              }
            } catch (e) { /* 单条消息解析失败忽略 */ }
          })
          stream.onerror = function () {
            if (finished) return
            var wasOk = streamOk
            streamOk = false
            if (stream) { try { stream.close() } catch (e) { /* ignore */ } stream = null }
            streamFails += 1
            if (wasOk) { tick() }
            if (streamFails <= 3 && !retryTimer) {
              retryTimer = setTimeout(function () { retryTimer = null; openStream() }, 4000)
            }
          }
        }

        tick()
        openStream()
        var timer = setInterval(tick, POLL_MS)
        function onVis() {
          if (typeof document === 'undefined') return
          if (document.visibilityState === 'hidden') { closeStream(); return }
          // 回到前台时重新给 SSE 机会：后台期间失败计数可能已超过 3，不复位就永远停在轮询。
          if (!stream && streamFails > 0) streamFails = 0
          tick()
          if (!stream && streamFails <= 3) openStream()
        }
        document.addEventListener('visibilitychange', onVis)
        return function () {
          alive = false
          aliveRef.current = false
          refreshRef.current = null
          finished = true
          clearInterval(timer)
          closeStream()
          document.removeEventListener('visibilitychange', onVis)
        }
      }, [sid])

      // 接管原生任务清单：只有我们的进度条确实在显示、且用户没有关掉「接管任务清单」时，
      // 才在 <html> 上打一个属性；样式表里的规则据此隐藏 DSH 自带的 todo 面板。
      // 不删改宿主 DOM，不碰宿主 React 树；组件卸载或插件停用后属性与样式一并消失，原生面板自动回来。
      // 用引用计数支持同一页面同时挂载多个进度条：最后一个可见实例卸载时才撤销标记。
      var lv0 = sid && data && data.sid === sid && data.live && typeof data.live === 'object' ? data.live : null
      var takeoverVisible = !!(lv0 && lv0.state && lv0.state !== 'empty')
      React.useEffect(function () {
        if (!takeoverVisible || prefs.takeover === false) return undefined
        if (typeof document === 'undefined' || !document.documentElement) return undefined
        var root = document.documentElement
        takeoverOwners += 1
        root.setAttribute('data-dsh-progress-owns-todos', '1')
        var released = false
        return function () {
          if (released) return
          released = true
          takeoverOwners = Math.max(0, takeoverOwners - 1)
          if (takeoverOwners === 0) root.removeAttribute('data-dsh-progress-owns-todos')
        }
      }, [takeoverVisible, prefs.takeover])

      // 目标带同样接管原生目标条：只有目标带确实渲染（存在未完成目标且未关掉「接管进行中的目标」）时才隐藏原生条。
      var gv0 = sid && data && data.sid === sid && data.goal && typeof data.goal === 'object' ? data.goal : null
      var goalTakeover = !!(gv0 && String(gv0.phase || '') !== 'complete') && prefs.takeoverGoal !== false
      React.useEffect(function () {
        if (!goalTakeover) return undefined
        if (typeof document === 'undefined' || !document.documentElement) return undefined
        var root = document.documentElement
        goalTakeoverOwners += 1
        root.setAttribute('data-dsh-progress-owns-goal', '1')
        var released = false
        return function () {
          if (released) return
          released = true
          goalTakeoverOwners = Math.max(0, goalTakeoverOwners - 1)
          if (goalTakeoverOwners === 0) root.removeAttribute('data-dsh-progress-owns-goal')
        }
      }, [goalTakeover])

      if (!sid || !data || data.sid !== sid) return null
      var live = data.live && typeof data.live === 'object' ? data.live : null
      var liveActive = !!(live && live.state && live.state !== 'empty')
      var goal = data.goal && typeof data.goal === 'object' ? data.goal : null
      var goalLive = !!(goal && String(goal.phase || '') !== 'complete')
      var goalOn = goalLive && prefs.takeoverGoal !== false
      // 既没有真实会话活动、也没有可接管的目标就隐藏：空白新会话上不挂空进度条，等本轮真正开始后再出现。
      if (!liveActive && !goalOn) return null

      // ---- 目标带（v1.0 定稿）：进度胶囊 .pd-dock-bar 的第一行，数据来自同一份 /live·/stream 的 goal 字段。 ----
      var roundsStarted = goal && Number.isFinite(Number(goal.roundsStarted)) ? Math.max(0, Number(goal.roundsStarted)) : 0
      var maxRounds = goal && Number.isFinite(Number(goal.maxGoalRounds)) ? Math.max(0, Number(goal.maxGoalRounds)) : 0
      var goalExhausted = !!(goal && (goal.exhausted === true || (maxRounds > 0 && roundsStarted >= maxRounds)))
      var goalPhaseRaw = goal ? String(goal.phase || '') : ''
      var goalActivation = goal && goal.activation === 'disarmed' ? 'disarmed' : 'armed'
      var goalCanPause = !!(goal && goalPhaseRaw === 'active' && goal.activation !== 'disarmed' && goal.canPause !== false)
      var goalCanResume = !!(goal && goal.canResume === true)
      var goalCanEdit = !!(goal && goal.canEdit !== false)
      var goalCanClear = !!(goal && goal.canClear !== false)
      var goalBlocked = goal && goal.blockedReason && typeof goal.blockedReason === 'object' && goal.blockedReason.message ? String(goal.blockedReason.message) : ''
      var goalPhase = 'active'
      if (goalExhausted) goalPhase = 'exhausted'
      else if (goalPhaseRaw === 'blocked') goalPhase = 'blocked'
      else if (goalPhaseRaw === 'paused' || (goalPhaseRaw === 'active' && goal.activation === 'disarmed')) goalPhase = 'paused'
      // 本轮没有活动时目标带只留一行安静状态（idle）；有活动时按真实阶段着色。
      var goalBeltPhase = liveActive ? goalPhase : 'idle'
      var goalClsKey = goalBeltPhase === 'active' ? 'active' : goalBeltPhase === 'paused' ? 'warn' : (goalBeltPhase === 'blocked' || goalBeltPhase === 'exhausted') ? 'err' : 'muted'
      var goalText = goal ? String(goal.objective || '') : ''
      var goalWord = ''
      var goalWordTitle = ''
      if (goalBeltPhase === 'paused') { goalWord = '已暂停 · 待恢复'; goalWordTitle = '目标已被暂停，恢复后从断点继续' }
      else if (goalBeltPhase === 'blocked') { goalWord = goalBlocked ? '受阻 · ' + goalBlocked : '受阻'; goalWordTitle = goalBlocked ? '受阻原因：' + goalBlocked : '目标受到阻塞' }
      else if (goalBeltPhase === 'exhausted') { goalWord = '预算用尽'; goalWordTitle = '轮次预算已用尽：调高最大轮次后可恢复' }
      else if (goalBeltPhase === 'idle') { goalWord = '本轮尚无活动'; goalWordTitle = '目标仍在进行中，本轮尚未开始' }
      var goalRailPct = maxRounds > 0 ? Math.min(100, Math.max(0, (roundsStarted / maxRounds) * 100)) : 0
      var goalRailText = (Math.round(goalRailPct * 100) / 100) + '%'

      // 菜单定位：以整条目标带的底边定 top、以 ⋯ 按钮的右缘定 right（在 .pd-dock 内实测；
      // 窄容器顶栏换行/目标带变高时菜单仍落在带子下方、不被内容压住；无布局环境时回落到 CSS 默认值）。
      function placeGoalMenu() {
        var dock = dockRef.current
        var btn = goalMoreRef.current
        if (!dock || !btn || typeof dock.getBoundingClientRect !== 'function' || typeof btn.getBoundingClientRect !== 'function') return
        try {
          var d = dock.getBoundingClientRect()
          var b = btn.getBoundingClientRect()
          if (!d || !b || !(b.width || b.height) || !(d.width || d.height)) return
          var style = dock.style
          if (!style || typeof style.setProperty !== 'function') return
          var band = typeof dock.querySelector === 'function' ? dock.querySelector('.pd-gb') : null
          var g = band && typeof band.getBoundingClientRect === 'function' ? band.getBoundingClientRect() : null
          var anchorBottom = g && g.height ? g.bottom : b.bottom
          style.setProperty('--pd-gb-menu-top', Math.max(0, Math.round(anchorBottom - d.top + 6)) + 'px')
          style.setProperty('--pd-gb-menu-right', Math.max(0, Math.round(d.right - b.right)) + 'px')
        } catch (e) { /* 测试或无布局环境：保持 CSS 默认定位 */ }
      }
      function clearGoalArm() {
        if (goalArmTimer.current) { clearTimeout(goalArmTimer.current); goalArmTimer.current = null }
      }
      function showGoalError(msg) {
        setGoalErr(msg)
        if (goalErrTimer.current) clearTimeout(goalErrTimer.current)
        goalErrTimer.current = setTimeout(function () { goalErrTimer.current = null; if (aliveRef.current) setGoalErr('') }, 6000)
      }
      function closeGoalMenu(returnFocus) {
        clearGoalArm()
        setGoalMenu('')
        var more = goalMoreRef.current
        if (returnFocus && more && typeof more.focus === 'function') more.focus()
      }
      function runGoal(action, extra) {
        if (!sid || goalBusy) return Promise.resolve(false)
        setGoalBusy(action)
        setGoalErr('')
        return postControl(sid, action, extra).then(function (r) {
          if (!aliveRef.current) return false
          setGoalBusy('')
          if (r.ok) {
            var nextGoal = r.data && r.data.goal && typeof r.data.goal === 'object' ? r.data.goal : null
            var nextCtl = r.data && r.data.control && typeof r.data.control === 'object' ? r.data.control : null
            setData(function (prev) {
              if (!prev || prev.sid !== sid) return prev
              return Object.assign({}, prev, { goal: nextGoal, control: nextCtl || prev.control || null })
            })
            if (nextCtl) setControl(nextCtl)
            if (typeof refreshRef.current === 'function') refreshRef.current()
            return true
          }
          showGoalError(controlErrorText(r))
          return false
        })
      }
      function pauseGoal() {
        clearGoalArm()
        setGoalMenu('')
        runGoal('goal-pause')
      }
      function resumeGoal() {
        clearGoalArm()
        setGoalMenu('')
        runGoal('goal-resume')
      }
      function startEditGoal(focusWhat) {
        if (!goal || goalBusy) return
        setGoalDraft(String(goal.objective || ''))
        setGoalRounds(String(maxRounds > 0 ? maxRounds : 1))
        setGoalErr('')
        goalResumeRef.current = false
        goalFocusRef.current = focusWhat === 'rounds' ? 'rounds' : 'text'
        setGoalEditing(true)
      }
      function raiseGoalBudget() {
        clearGoalArm()
        setGoalMenu('')
        startEditGoal('rounds')
        // 「调高轮次」的承诺是「调高并恢复」：宿主的 goals.edit 只改轮次、不会解除暂停/受阻，所以保存成功后还要链一次 goal-resume。
        goalResumeRef.current = true
      }
      function cancelEditGoal() {
        if (goalBusy === 'goal-edit') return
        goalResumeRef.current = false
        setGoalEditing(false)
        setGoalErr('')
      }
      function saveGoalEdit() {
        if (!goal || goalBusy) return
        var objText = String(goalDraft || '').trim()
        if (!objText) { showGoalError('目标内容不能为空'); return }
        if (objText.length > 16000) { showGoalError('目标内容过长（上限 16000 字符）'); return }
        var roundsText = String(goalRounds || '').trim()
        var roundsNext = Number(roundsText)
        if (!roundsText || !Number.isInteger(roundsNext) || roundsNext < 1) { showGoalError('最大轮次必须是正整数'); return }
        if (roundsNext > 100000) { showGoalError('最大轮次过大（上限 100000）'); return }
        var patch = {}
        if (objText !== String(goal.objective || '')) patch.objective = objText
        if (roundsNext !== maxRounds) patch.maxGoalRounds = roundsNext
        if (!patch.objective && !patch.maxGoalRounds) { setGoalEditing(false); setGoalErr(''); return }
        runGoal('goal-edit', patch).then(function (ok) {
          if (!ok || !aliveRef.current) return
          setGoalEditing(false)
          if (goalResumeRef.current) {
            goalResumeRef.current = false
            runGoal('goal-resume')
          }
        })
      }
      function toggleGoalMenu() {
        if (goalBusy) return
        clearGoalArm()
        setGoalMenu(function (m) { return m ? '' : 'open' })
      }
      function onGoalClear() {
        if (goalBusy) return
        if (goalMenu !== 'armed') {
          setGoalMenu('armed')
          clearGoalArm()
          goalArmTimer.current = setTimeout(function () {
            goalArmTimer.current = null
            if (aliveRef.current) setGoalMenu(function (m) { return m === 'armed' ? 'open' : m })
          }, 3500)
          return
        }
        clearGoalArm()
        setGoalMenu('')
        runGoal('goal-clear')
      }
      function goalEditKeyDown(e) {
        if (!e) return
        if (e.key === 'Escape') { e.preventDefault(); cancelEditGoal(); return }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveGoalEdit() }
      }

      // 目标带（非编辑态的文字行 + ⋯ 菜单）与编辑态表单。quiet（本轮尚无活动）时仍渲染目标带。
      var goalBandNode = null
      var goalErrNode = null
      var goalMenuNode = null
      if (goalOn) {
        var goalEditErr = goalErr ? h('div', { className: 'pd-gb-err', role: 'alert' }, goalMenuIcon('warn'), goalErr) : null
        if (goalEditing) {
          goalBandNode = h('div', {
            className: cx('pd-gb', 'is-' + goalClsKey, 'is-editing'),
            'data-goal-phase': goalPhaseRaw,
            'data-goal-activation': goalActivation,
            'data-goal-action': 'edit'
          },
            h('textarea', {
              className: 'pd-gb-ta',
              ref: goalTaRef,
              rows: 2,
              value: goalDraft,
              'aria-label': '目标内容',
              placeholder: '写下这一阶段要达成的目标…',
              disabled: goalBusy === 'goal-edit',
              onChange: function (e) { setGoalDraft(e && e.target && typeof e.target.value === 'string' ? e.target.value : '') },
              onKeyDown: goalEditKeyDown
            }),
            h('div', { className: 'pd-gb-editrow' },
              h('label', null, '最大轮次 ',
                h('input', {
                  className: 'pd-gb-num',
                  ref: goalNumRef,
                  type: 'number',
                  min: 1,
                  max: 100000,
                  step: 1,
                  inputMode: 'numeric',
                  value: goalRounds,
                  'aria-label': '最大轮次',
                  disabled: goalBusy === 'goal-edit',
                  onChange: function (e) { setGoalRounds(e && e.target && e.target.value != null ? String(e.target.value) : '') },
                  onKeyDown: goalEditKeyDown
                }),
                ' 轮'),
              h('span', { className: 'pd-gb-hint' }, 'Ctrl+Enter 保存 · Esc 取消'),
              h('span', { className: 'pd-gb-editbtns' },
                h('button', { type: 'button', className: 'pd-dock-ctl-btn', 'data-goal-action': 'edit-cancel', disabled: !!goalBusy, onClick: cancelEditGoal }, '取消'),
                h('button', { type: 'button', className: 'pd-dock-ctl-btn is-cont', 'data-goal-action': 'edit-save', disabled: !!goalBusy || !String(goalDraft || '').trim(), onClick: saveGoalEdit }, goalBusy === 'goal-edit' ? '保存中…' : '保存'))),
            goalEditErr)
        } else {
          var goalPrimary = null
          if (goalBeltPhase === 'active' && goalCanPause) {
            goalPrimary = h('button', {
              type: 'button',
              className: 'pd-dock-ctl-btn is-pause',
              'data-goal-action': 'pause',
              title: '暂停目标：保留已有进展和排队消息，之后可点「恢复目标」接着做',
              disabled: !!goalBusy,
              onClick: pauseGoal
            }, '暂停目标')
          } else if ((goalBeltPhase === 'paused' || goalBeltPhase === 'blocked') && goalCanResume) {
            goalPrimary = h('button', {
              type: 'button',
              className: 'pd-dock-ctl-btn is-cont',
              'data-goal-action': 'resume',
              title: goalBeltPhase === 'paused' ? '恢复目标：解除暂停，从断点接着做' : '恢复目标：解除阻塞后继续',
              disabled: !!goalBusy,
              onClick: resumeGoal
            }, '恢复目标')
          } else if (goalBeltPhase === 'exhausted') {
            goalPrimary = h('button', {
              type: 'button',
              className: 'pd-dock-ctl-btn is-cont',
              'data-goal-action': 'raise',
              title: '调高最大轮次并恢复目标',
              disabled: !!goalBusy,
              onClick: raiseGoalBudget
            }, '调高轮次')
          }
          goalBandNode = h('div', {
            className: cx('pd-gb', 'is-' + goalClsKey, goalOpen && 'is-expanded'),
            'data-goal-phase': goalPhaseRaw,
            'data-goal-activation': goalActivation,
            'data-goal-action': 'strip'
          },
            goalNebSvg(),
            h('button', {
              type: 'button',
              className: 'pd-gb-textbtn',
              'aria-expanded': goalOpen ? 'true' : 'false',
              title: goalText,
              onClick: function () { setGoalOpen(function (v) { return !v }) }
            },
              h('span', { className: 'pd-gb-label' }, goalText),
              goalChevSvg()),
            goalWord ? h('span', { className: 'pd-gb-state', title: goalWordTitle }, goalWord) : null,
            h('span', {
              className: 'pd-gb-rounds',
              title: '最大轮次 ' + maxRounds + ' 轮 · 已开始 ' + roundsStarted + ' 轮',
              'aria-label': '目标轮次：已开始 ' + roundsStarted + ' 轮，预算 ' + maxRounds + ' 轮'
            },
              h('b', null, String(roundsStarted)),
              h('i', null, '/'),
              String(maxRounds) + ' 轮'),
            h('span', { className: 'pd-gb-rail', 'aria-hidden': true },
              roundsStarted > 0 ? h('span', { style: { width: goalRailText } }) : null),
            h('span', { className: 'pd-gb-act' },
              goalPrimary,
              h('button', {
                type: 'button',
                className: 'pd-dock-gear pd-gb-more',
                ref: goalMoreRef,
                'aria-haspopup': 'menu',
                'aria-expanded': goalMenu ? 'true' : 'false',
                'aria-label': '更多目标操作',
                title: '更多目标操作',
                disabled: !!goalBusy,
                onClick: toggleGoalMenu
              }, goalMoreSvg())))
          goalErrNode = goalErr ? h('div', { className: 'pd-gb-err', role: 'alert' }, goalMenuIcon('warn'), goalErr) : null
        }
        if (goalMenu && !goalEditing) {
          var armed = goalMenu === 'armed'
          goalMenuNode = h('div', {
            className: 'pd-gb-menu',
            role: 'menu',
            'aria-label': '更多目标操作',
            onKeyDown: function (e) {
              if (e && e.key === 'Escape') { e.preventDefault(); closeGoalMenu(true) }
            }
          },
            h('button', {
              type: 'button',
              className: cx('pd-gb-mi', !armed && 'is-focus'),
              role: 'menuitem',
              'data-goal-action': 'edit',
              disabled: !goalCanEdit || !!goalBusy,
              onClick: function () { closeGoalMenu(false); startEditGoal('text') }
            }, goalMenuIcon('edit'), '编辑目标…'),
            h('button', {
              type: 'button',
              className: 'pd-gb-mi',
              role: 'menuitem',
              'data-goal-action': 'edit-rounds',
              disabled: !goalCanEdit || !!goalBusy,
              onClick: function () { closeGoalMenu(false); startEditGoal('rounds') }
            }, goalMenuIcon('sliders'), '调整最大轮次…'),
            goalCanClear ? h('div', { className: 'pd-gb-sep', role: 'separator' }) : null,
            goalCanClear ? (armed
              ? h('button', {
                type: 'button',
                className: 'pd-gb-mi is-danger is-armed',
                role: 'menuitem',
                'data-goal-action': 'clear-confirm',
                disabled: !!goalBusy,
                onClick: onGoalClear
              }, goalMenuIcon('trash'), '确认清除目标', h('small', null, '3.5s'))
              : h('button', {
                type: 'button',
                className: 'pd-gb-mi is-danger',
                role: 'menuitem',
                'data-goal-action': 'clear',
                disabled: !!goalBusy,
                onClick: onGoalClear
              }, goalMenuIcon('trash'), '清除目标…')) : null)
        }
      }

      if (!liveActive) {
        // 目标在而本轮尚无活动：只渲染目标带与一行安静状态，不挂空进度条顶栏，原生条也不闪现。
        return h('div', {
          className: cx('pd-dock', 'is-accent'),
          ref: dockRef,
          'data-session': sid,
          'data-state': '',
          'data-pd-theme': prefs.theme || 'auto',
          'data-pd-font-size': prefs.fontSize || 'md',
          'data-pd-font-weight': prefs.fontWeight || 'auto',
          'data-collapsed': 'false'
        },
          h('div', { className: 'pd-dock-bar', role: 'group', 'aria-label': '会话进度' },
            goalBandNode,
            goalErrNode,
            h('div', { className: 'pd-gb-quiet' }, '本轮尚无活动 —— 目标仍在进行，下一轮开始后这里会接上实况。')),
          goalMenuNode)
      }
      var state = liveNormalize(live.state)
      var tone = liveTone(state)
      var toneClass = 'is-' + tone
      var stateText = dockStateText(live, state)
      var percent = state === 'delivered' ? 100 : clampPct(live.percent)
      fxStateRef.current = { state: state, percent: percent, tone: tone, skin: skin0 }
      var details = []
      if (live.todoTotal) details.push('待办 ' + (live.todoDone || 0) + '/' + live.todoTotal)
      if (live.phaseLabel && state === 'running') details.push(live.phaseLabel)
      if (live.turnNo) details.push('第 ' + live.turnNo + ' 轮')
      var title = data.title || live.displayTitle || live.title || '未命名任务'

      var line = dockLine(live, state)
      var stages = line.nodes
      var telemetry = live && live.telemetry && typeof live.telemetry === 'object' ? live.telemetry : null
      var health = live && live.health && typeof live.health === 'object' ? live.health : null
      var pace = live && live.pace && typeof live.pace === 'object' ? live.pace : null
      var agentsDetail = live && Array.isArray(live.agents) ? live.agents.filter(function (a) { return a && typeof a === 'object' }) : []
      var showTelemetry = prefs.showTelemetry !== false && !!telemetry && (telemetry.tokens || telemetry.tools || telemetry.steps || telemetry.code)
      var showHealth = prefs.showHealth !== false && !!health && Array.isArray(health.signals)
      var healthSignals = showHealth ? health.signals : []
      var etaConfidence = etaConfidenceLabel(live)
      // 计划型任务超过 4 项时先展示前 3 项，其余折叠为「展开全部 N 项」按钮，避免进度条把对话区挤没。
      var planMany = line.kind === 'plan' && stages.length > 4
      var shownStages = planMany && !listExpanded ? stages.slice(0, 3) : stages
      var curNode = null
      for (var ci = 0; ci < stages.length; ci++) if (stages[ci].state === 'current') { curNode = stages[ci]; break }
      var timing = dockTiming(live, state)
      var running = state === 'running'
      var diag = diagOf(live)
      var ctl = control && typeof control === 'object' ? control : null
      var showPause = running && !!(ctl && ctl.canPause)
      var showTerm = running && !!(ctl && ctl.canTerminate)
      var showContinue = !running && !!(ctl && ctl.canContinue)
      var contLabel = diag && diag.retryable ? '重试并继续' : '继续'
      var diagBox = diag ? h('div', {
        className: cx('pd-dock-diag', 'is-' + diagTone(state, diag)),
        role: 'status',
        'data-diag-code': diag.code || '',
        'data-diag-kind': diag.kind || ''
      },
        h('span', { className: 'pd-dock-diag-code' }, diag.code || 'UNKNOWN'),
        h('span', { className: 'pd-dock-diag-title' }, diag.title || ''),
        h('span', { className: cx('pd-dock-diag-verdict', diagVerdictClass(diag)) }, diag.verdict || ''),
        h('span', { className: 'pd-dock-diag-line' }, h('span', { className: 'pd-dock-diag-key' }, '原因'), diag.cause || diag.message || ''),
        h('span', { className: 'pd-dock-diag-line' }, h('span', { className: 'pd-dock-diag-key' }, '结论'), diag.conclusion || '')
      ) : null
      var complexityChip = prefs.showComplexity !== false ? dockComplexity(live) : null
      var etaPill = ''
      var etaClock = ''
      var etaTitle = running ? timing.etaTitle : undefined
      if (running && prefs.showEta !== false) {
        var liveEtaClock = live && live.etaAt && !live.etaOverdue && Number(live.etaMs) > 0 ? dockClock(live.etaAt) : ''
        if (liveEtaClock) {
          etaClock = liveEtaClock
          etaPill = '预计 ' + liveEtaClock + ' 完成'
          etaTitle = [timing.eta, timing.etaTitle].filter(Boolean).join(' · ') || etaTitle
        } else if (timing.eta) etaPill = timing.eta
      } else if (!running && prefs.showEta !== false && timing.elapsed && state !== 'empty') etaPill = '本轮用时 ' + timing.elapsed
      if (running && etaConfidence) etaTitle = [etaTitle, '置信度：' + etaConfidence].filter(Boolean).join(' · ')
      var footNote = ''
      if (running) {
        var todoNowText = live && live.todoNow ? String(live.todoNow) : ''
        var doing = ''
        if (line.kind !== 'adhoc') {
          if (todoNowText) doing = todoNowText
          else if (line.kind === 'plan' && curNode) doing = curNode.title || curNode.label
        }
        if (doing) footNote += '正在做：' + doing
        if (timing.elapsed) footNote += (footNote ? ' · ' : '') + '已用 ' + timing.elapsed
      }

      // 收起 / 展开：像 DSH 原生任务条一样可以收成一条单行摘要；选择记入偏好，刷新页面后保持。
      function applyCollapsed(next) {
        setCollapsed(next)
        if (next) {
          setSettingsOpen(false)
          setGoalMenu('')
          setGoalEditing(false)
          setGoalErr('')
          if (goalArmTimer.current) { clearTimeout(goalArmTimer.current); goalArmTimer.current = null }
        }
        setPrefs(function (p) { var n = Object.assign({}, p, { collapsed: next }); savePrefs(n); return n })
      }
      function toggleCollapsed() { applyCollapsed(!collapsed) }

      // 复制文本：优先用异步剪贴板 API；不可用时退回临时 textarea + execCommand。
      function copyText(text, onDone, onFail) {
        function done() {
          if (typeof onDone === 'function') onDone()
        }
        function fail() {
          if (typeof onFail === 'function') onFail()
        }
        function legacy() {
          try {
            var ta = document.createElement('textarea')
            ta.value = text
            ta.setAttribute('readonly', '')
            ta.style.position = 'fixed'
            ta.style.opacity = '0'
            if (document.body && document.body.appendChild) document.body.appendChild(ta)
            if (ta.select) ta.select()
            var ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
            if (ta.parentNode && ta.parentNode.removeChild) ta.parentNode.removeChild(ta)
            if (ok) done()
            else fail()
          } catch (e) { fail() }
        }
        try {
          if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(done, legacy)
            return
          }
        } catch (e) { /* fall through */ }
        legacy()
      }

      // 复制进展摘要
      function copyProgress() {
        var text = buildProgressText({ title: title, stateText: stateText, percent: percent, etaText: etaPill, line: line, telemetry: telemetry, health: health, agents: agentsDetail })
        copyText(text, function () {
          setCopied(true)
          if (copyTimer.current) clearTimeout(copyTimer.current)
          copyTimer.current = setTimeout(function () { copyTimer.current = null; setCopied(false) }, 1600)
        })
      }

      // 会话控制：暂停 / 终止 / 继续。动作本身在 Host 侧经 DSH 公开服务完成；这里只发请求、展示忙碌与错误。
      function showCtlError(msg) {
        setCtlErr(msg)
        if (ctlErrTimer.current) clearTimeout(ctlErrTimer.current)
        ctlErrTimer.current = setTimeout(function () { ctlErrTimer.current = null; if (aliveRef.current) setCtlErr('') }, 6000)
      }
      function sendControl(action) {
        if (!sid || ctlBusy) return
        setCtlBusy(action)
        setCtlErr('')
        postControl(sid, action).then(function (r) {
          if (!aliveRef.current) return
          setCtlBusy('')
          if (r.ok) {
            if (typeof refreshRef.current === 'function') refreshRef.current()
            return
          }
          showCtlError(controlErrorText(r))
        })
      }

      // 本轮遥测条：输出/输入 token、缓存命中率、工具调用与失败、步骤、代码改动量、节奏趋势。
      var telemetryItems = []
      if (showTelemetry) {
        var tk = telemetry.tokens || {}
        if (Number(tk.output) > 0 || Number(tk.input) > 0) {
          telemetryItems.push(h('span', {
            key: 'tokens',
            className: 'pd-dock-stat',
            role: 'listitem',
            'data-metric': 'tokens',
            title: '本轮 token 用量：输出 ' + (Number(tk.output) || 0) + '，输入 ' + (Number(tk.input) || 0) + '，缓存读取 ' + (Number(tk.cacheRead) || 0) + '，缓存写入 ' + (Number(tk.cacheWrite) || 0)
          },
            h('span', { className: 'pd-dock-stat-key' }, '输出'),
            h('span', { className: 'pd-dock-stat-val' }, fmtTokens(tk.output) + ' tok'),
            Number(tk.input) > 0 ? h('span', { className: 'pd-dock-stat-sub' }, '入 ' + fmtTokens(tk.input)) : null))
        }
        if (telemetry.cacheHitRate != null) {
          telemetryItems.push(h('span', {
            key: 'cache',
            className: 'pd-dock-stat',
            role: 'listitem',
            'data-metric': 'cache',
            title: '缓存命中率 = 缓存读取 /（输入 + 缓存读取），来自本轮 assistant/message 的 usage 字段'
          },
            h('span', { className: 'pd-dock-stat-key' }, '缓存命中'),
            h('span', { className: 'pd-dock-stat-val' }, fmtRate(telemetry.cacheHitRate))))
        }
        var tl = telemetry.tools || {}
        if (Number(tl.calls) > 0) {
          telemetryItems.push(h('span', {
            key: 'tools',
            className: cx('pd-dock-stat', Number(tl.errors) > 0 && 'is-err'),
            role: 'listitem',
            'data-metric': 'tools',
            'data-tool-errors': Number(tl.errors) || 0,
            title: '本轮工具调用 ' + (Number(tl.calls) || 0) + ' 次' + (Number(tl.errors) > 0 ? '，其中失败 ' + tl.errors + ' 次' : '，全部成功')
          },
            h('span', { className: 'pd-dock-stat-key' }, '工具'),
            h('span', { className: 'pd-dock-stat-val' }, Number(tl.calls) + ' 次'),
            Number(tl.errors) > 0 ? h('span', { className: 'pd-dock-stat-sub' }, '失败 ' + tl.errors) : null))
        }
        if (Number(telemetry.steps) > 0) {
          telemetryItems.push(h('span', {
            key: 'steps',
            className: 'pd-dock-stat',
            role: 'listitem',
            'data-metric': 'steps',
            title: '本轮执行的步骤数'
          },
            h('span', { className: 'pd-dock-stat-key' }, '步骤'),
            h('span', { className: 'pd-dock-stat-val' }, Number(telemetry.steps) + ' 步')))
        }
        var cd = telemetry.code || {}
        if (Number(cd.linesAdded) > 0 || Number(cd.linesRemoved) > 0) {
          telemetryItems.push(h('span', {
            key: 'code',
            className: 'pd-dock-stat',
            role: 'listitem',
            'data-metric': 'code',
            title: '本轮代码改动：' + (Number(cd.edits) || 0) + ' 次编辑，涉及 ' + (Number(cd.files) || 0) + ' 个文件'
          },
            h('span', { className: 'pd-dock-stat-key' }, '改动'),
            h('span', { className: 'pd-dock-stat-val' }, '+' + (Number(cd.linesAdded) || 0) + ' / −' + (Number(cd.linesRemoved) || 0) + ' 行')))
        }
        if (pace && Number(pace.samples) >= 2 && PACE_TREND_LABELS[pace.trend]) {
          telemetryItems.push(h('span', {
            key: 'pace',
            className: 'pd-dock-stat',
            role: 'listitem',
            'data-metric': 'pace',
            'data-pace-trend': pace.trend,
            title: '节奏：最近 ' + pace.samples + ' 个已完成轮次平均用时 ' + fmtSpan(pace.avgMs) + '，最近一轮 ' + fmtSpan(pace.lastMs) + '（样本置信度：' + (ETA_CONFIDENCE_LABELS[pace.confidence] || '低') + '）'
          },
            h('span', { className: 'pd-dock-stat-key' }, '节奏'),
            h('span', { className: 'pd-dock-stat-val' }, PACE_TREND_LABELS[pace.trend]),
            pace.avgMs ? h('span', { className: 'pd-dock-stat-sub' }, '均 ' + fmtSpan(pace.avgMs)) : null))
        }
      }

      // 健康提醒：只显示服务端判定的真实信号（工具连续失败、失败率偏高、停滞、超出预计等）。
      var signalsRow = healthSignals.length
        ? h('div', { className: 'pd-dock-signals', role: 'list', 'aria-label': '健康提醒' },
            healthSignals.map(function (sg, i) {
              return h('span', {
                key: sg.key || i,
                className: 'pd-dock-signal is-' + (sg.tone || 'info'),
                role: 'listitem',
                'data-signal': sg.key || '',
                title: sg.detail || sg.label
              },
                h('span', { className: 'pd-dock-signal-dot', 'aria-hidden': true }),
                h('span', { className: 'pd-dock-signal-label' }, sg.label || '提醒'),
                sg.detail ? h('span', { className: 'pd-dock-signal-detail' }, sg.detail) : null)
            }))
        : null

      // 子智能体逐个进度：每个子智能体一条迷你进度条，显示名称、阶段/状态与完成度。
      var agentsRow = prefs.showAgents !== false && agentsDetail.length
        ? h('div', { className: 'pd-dock-agents-row', role: 'list', 'aria-label': '子智能体进展' },
            agentsDetail.map(function (a, i) {
              var ap = clampPct(a.percent)
              var am = a.telemetry && typeof a.telemetry === 'object' ? a.telemetry : null
              return h('div', {
                key: a.id || i,
                className: cx('pd-dock-agent', a.active && 'is-active', !a.active && 'is-idle'),
                role: 'listitem',
                'data-agent': a.id || '',
                'data-agent-state': a.state || '',
                title: (a.label || '子智能体') + ' · ' + (a.stateLabel || a.state || '') + (a.phaseLabel ? ' · ' + a.phaseLabel : '') + (a.etaText ? ' · ' + a.etaText : '') + (am && am.tools ? ' · 工具 ' + am.tools + ' 次' : '')
              },
                h('span', { className: 'pd-dock-agent-head' },
                  h('span', { className: 'pd-dock-agent-name' }, a.label || '子智能体'),
                  h('span', { className: 'pd-dock-agent-meta' }, (a.phaseLabel || a.stateLabel || '') + (a.active ? ' · ' + ap + '%' : ''))),
                h('span', { className: 'pd-dock-agent-track', 'aria-hidden': true },
                  h('span', { className: 'pd-dock-agent-fill', style: { width: ap + '%' } })))
            }))
        : null

      return h('div', {
        className: cx('pd-dock', toneClass, state === 'running' && 'is-running', collapsed && 'is-collapsed'),
        ref: dockRef,
        'data-session': sid,
        'data-state': state || '',
        'data-pd-theme': prefs.theme || 'auto',
        'data-pd-font-size': prefs.fontSize || 'md',
        'data-pd-font-weight': prefs.fontWeight || 'auto',
        'data-collapsed': collapsed ? 'true' : 'false'
      },
      h('div', { className: 'pd-dock-bar', role: 'group', 'aria-label': '会话进度' },
        skin0 ? h('canvas', { key: 'fx', ref: fxRef, className: 'pd-dock-fx pd-dock-fx-' + skin0, 'aria-hidden': 'true' }) : null,
        collapsed ? null : goalBandNode,
        collapsed ? null : goalErrNode,
        h('div', { className: 'pd-dock-top' },
          h('button', {
            type: 'button',
            className: 'pd-dock-summary',
            title: collapsed ? '展开进度详情' : '收起进度条',
            'aria-expanded': collapsed ? 'false' : 'true',
            'aria-controls': 'pd-dock-body',
            onClick: toggleCollapsed
          },
            h('span', { className: cx('pd-dock-glyph', toneClass), 'aria-hidden': true }, dockCodeGlyph()),
            h('span', { className: 'pd-dock-title', title: title }, title)
          ),
          !collapsed && complexityChip ? h('span', { className: 'pd-dock-complexity is-' + complexityChip.key, title: complexityChip.title, 'data-complexity': complexityChip.key }, '复杂度 · ' + complexityChip.label) : null,
          h('span', { className: 'pd-dock-meta' },
            h('span', { className: cx('pd-dock-state', toneClass) }, stateText),
            healthSignals.length ? h('span', {
              className: 'pd-dock-health is-' + (health.level || 'good'),
              'data-health': health.level || 'good',
              'data-health-score': health.score == null ? undefined : health.score,
              title: healthSignals.map(function (s) { return (s.label || '') + (s.detail ? '：' + s.detail : '') }).join('\n'),
            },
              h('span', { className: 'pd-dock-health-dot', 'aria-hidden': true }),
              (healthSignals[0].label || '需关注') + (healthSignals.length > 1 ? ' +' + (healthSignals.length - 1) : '')
            ) : null,
            details.length ? h('span', { className: 'pd-dock-details', title: details.join(' · ') }, details.join(' · ')) : null,
            !collapsed && etaPill ? h('span', { className: 'pd-dock-eta', title: etaTitle, 'data-eta-clock': etaClock || undefined, 'data-eta-confidence': etaConfidence || undefined }, etaPill) : null,
            h('span', { className: 'pd-dock-actions' },
            ctlErr ? h('span', { className: 'pd-dock-ctl-err', role: 'alert', title: ctlErr }, ctlErr) : null,
            (showPause || showTerm || showContinue) ? h('span', { className: 'pd-dock-ctl', role: 'group', 'aria-label': '会话控制' },
              showPause ? h('button', {
                type: 'button',
                className: 'pd-dock-ctl-btn is-pause',
                'data-control': 'pause',
                disabled: !!ctlBusy,
                title: '暂停：停住本轮和运行中的子智能体，保留已排队的消息；之后点「继续」从断点接着做',
                onClick: function () { sendControl('pause') }
              }, ctlBusy === 'pause' ? '暂停中…' : '暂停') : null,
              showTerm ? h('button', {
                type: 'button',
                className: 'pd-dock-ctl-btn is-term',
                'data-control': 'terminate',
                disabled: !!ctlBusy,
                title: '终止：停止本轮和运行中的子智能体，并丢弃未发送的排队消息；之后点「继续」可重新开始',
                onClick: function () { sendControl('terminate') }
              }, ctlBusy === 'terminate' ? '终止中…' : '终止') : null,
              showContinue ? h('button', {
                type: 'button',
                className: 'pd-dock-ctl-btn is-cont',
                'data-control': 'continue',
                disabled: !!ctlBusy,
                title: '继续：无需在会话里输入命令，插件通过宿主公开接口从断点继续这一轮',
                onClick: function () { sendControl('continue') }
              }, ctlBusy === 'continue' ? (diag && diag.retryable ? '重试中…' : '继续中…') : contLabel) : null
            ) : null,
            h('span', { className: 'pd-dock-pct' }, percent + '%'),
            h('button', {
              type: 'button',
              className: cx('pd-dock-copy', copied && 'is-copied'),
              title: copied ? '已复制进展摘要' : '复制进展摘要',
              'aria-label': copied ? '已复制进展摘要' : '复制进展摘要',
              onClick: copyProgress
            },
              copied
                ? h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                  h('polyline', { points: '20 6 9 17 4 12' }))
                : h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                  h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
                  h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }))
            ),
            h('button', {
              type: 'button',
              className: 'pd-dock-gear',
              title: '进度条设置',
              'aria-label': '进度条设置',
              'aria-expanded': settingsOpen ? 'true' : 'false',
              'aria-controls': 'pd-dock-settings',
              onClick: function () {
                // 收起状态下点齿轮：先展开进度条，再打开设置面板，避免面板被收起而看不到。
                if (collapsed) { applyCollapsed(false); setSettingsOpen(true) } else setSettingsOpen(!settingsOpen)
              }
            },
            h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true },
              h('line', { x1: 4, y1: 6, x2: 20, y2: 6 }),
              h('line', { x1: 4, y1: 12, x2: 20, y2: 12 }),
              h('line', { x1: 4, y1: 18, x2: 20, y2: 18 }),
              h('circle', { cx: 9, cy: 6, r: 2, fill: 'currentColor', stroke: 'none' }),
              h('circle', { cx: 15, cy: 12, r: 2, fill: 'currentColor', stroke: 'none' }),
              h('circle', { cx: 8, cy: 18, r: 2, fill: 'currentColor', stroke: 'none' })
            )),
            h('button', {
              type: 'button',
              className: 'pd-dock-collapse',
              title: collapsed ? '展开进度详情' : '收起进度条',
              'aria-label': collapsed ? '展开进度详情' : '收起进度条',
              'aria-expanded': collapsed ? 'false' : 'true',
              'aria-controls': 'pd-dock-body',
              onClick: toggleCollapsed
            },
              h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                h('polyline', { points: '6 15 12 9 18 15' })))
          ))
        ),
        collapsed ? null : h('div', { className: 'pd-dock-body', id: 'pd-dock-body' },
        h('div', {
          className: 'pd-dock-track',
          role: 'progressbar',
          'aria-label': '会话进度',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': percent,
          'aria-valuetext': percent + '%'
        }, h('div', { className: 'pd-dock-fill', style: { width: percent + '%' } })),
        diagBox,
        telemetryItems.length ? h('div', { className: 'pd-dock-telemetry', role: 'list', 'aria-label': '本轮遥测' }, telemetryItems) : null,
        signalsRow,
        agentsRow,
        h('div', { className: 'pd-dock-foot' },
          h('div', { className: 'pd-dock-stages', id: 'pd-dock-stages', role: 'list', 'aria-label': '任务进展线', 'data-line-kind': line.kind, title: line.kindLabel || undefined },
            shownStages.map(function (s, idx) {
              var nodeTime = prefs.showNodeTimes !== false ? dockNodeTime(s, running) : ''
              var nodeTitle = (s.title || s.label || '') + (nodeTime ? '（' + nodeTime + '）' : '')
              return h('span', {
                key: s.key || idx,
                className: 'pd-dock-stage is-' + (s.state || 'pending'),
                role: 'listitem',
                title: nodeTitle,
                'aria-current': s.state === 'current' ? 'step' : undefined
              },
              h('span', { className: 'pd-dock-stage-dot', 'aria-hidden': true }, s.state === 'done' ? '✓' : String(idx + 1)),
              h('span', { className: 'pd-dock-stage-label' }, s.label || ''),
              nodeTime ? h('span', { className: 'pd-dock-stage-time' }, nodeTime) : null)
            })
          ),
          planMany ? h('button', {
            type: 'button',
            className: 'pd-dock-moretasks',
            'aria-expanded': listExpanded ? 'true' : 'false',
            'aria-controls': 'pd-dock-stages',
            onClick: function () { setListExpanded(!listExpanded) }
          }, listExpanded ? '收起任务清单' : '展开全部 ' + stages.length + ' 项（还有 ' + (stages.length - shownStages.length) + ' 项）') : null,
          footNote ? h('span', { className: 'pd-dock-foot-note' }, footNote) : null
        ),
        settingsOpen ? h('div', { className: 'pd-dock-settings', id: 'pd-dock-settings', role: 'group', 'aria-label': '进度条设置' },
          h('div', { className: 'pd-dock-settings-row' },
            h('span', { className: 'pd-dock-settings-key' }, '主题皮肤'),
            h('div', { className: 'pd-dock-themes', role: 'radiogroup', 'aria-label': '主题皮肤' },
              THEMES.map(function (t) {
                var checked = (prefs.theme || 'auto') === t.key
                return h('button', {
                  key: t.key,
                  type: 'button',
                  role: 'radio',
                  className: 'pd-dock-theme',
                  'aria-checked': checked ? 'true' : 'false',
                  title: t.desc,
                  'data-theme': t.key,
                  onClick: function () {
                    setPrefs(function (p) { var next = Object.assign({}, p, { theme: t.key }); savePrefs(next); return next })
                  }
                },
                h('span', { className: 'pd-dock-swatch', style: { background: t.swatch }, 'aria-hidden': true }),
                t.label)
              })
            )
          ),
          h('div', { className: 'pd-dock-settings-row' },
            h('span', { className: 'pd-dock-settings-key' }, '全局字体'),
            h('div', { className: 'pd-dock-font-style' },
              h('div', { className: 'pd-dock-font-group' },
                h('span', { className: 'pd-dock-font-label' }, '字号'),
                h('div', { className: 'pd-dock-font-options', role: 'radiogroup', 'aria-label': '插件字号' },
                  FONT_SIZES.map(function (s) {
                    var checked = (prefs.fontSize || 'md') === s.key
                    return h('button', {
                      key: s.key,
                      type: 'button',
                      role: 'radio',
                      className: 'pd-dock-theme',
                      'aria-checked': checked ? 'true' : 'false',
                      title: s.desc,
                      'data-font-size': s.key,
                      onClick: function () {
                        setPrefs(function (p) { var next = Object.assign({}, p, { fontSize: s.key }); savePrefs(next); return next })
                      }
                    }, s.label)
                  })
                )
              ),
              h('div', { className: 'pd-dock-font-group' },
                h('span', { className: 'pd-dock-font-label' }, '字重'),
                h('div', { className: 'pd-dock-font-options', role: 'radiogroup', 'aria-label': '插件字重' },
                  FONT_WEIGHTS.map(function (w) {
                    var checked = (prefs.fontWeight || 'auto') === w.key
                    return h('button', {
                      key: w.key,
                      type: 'button',
                      role: 'radio',
                      className: 'pd-dock-theme',
                      'aria-checked': checked ? 'true' : 'false',
                      title: w.desc,
                      'data-font-weight': w.key,
                      onClick: function () {
                        setPrefs(function (p) { var next = Object.assign({}, p, { fontWeight: w.key }); savePrefs(next); return next })
                      }
                    }, w.label)
                  })
                )
              )
            )
          ),
          h('div', { className: 'pd-dock-settings-row' },
            h('span', { className: 'pd-dock-settings-key' }, '显示项目'),
            h('div', { className: 'pd-dock-toggles' },
              PREF_TOGGLES.map(function (t) {
                var on = prefs[t.key] !== false
                return h('button', {
                  key: t.key,
                  type: 'button',
                  className: cx('pd-dock-toggle', on && 'is-on'),
                  'aria-pressed': on ? 'true' : 'false',
                  'data-pref': t.key,
                  onClick: function () {
                    setPrefs(function (p) { var next = Object.assign({}, p); next[t.key] = !(p[t.key] !== false); savePrefs(next); return next })
                  }
                },
                h('span', { className: 'pd-dock-toggle-mark', 'aria-hidden': true }, on ? '✓' : ''),
                t.label)
              })
            )
          )
        ) : null
        )
      ), collapsed ? null : goalMenuNode)
    }

    // -----------------------------------------------------------------------
    // 目标带（v1.0 定稿 design/v1.0-goal-belt.css / v1.0-goal-belt-states.html）：内联 SVG 图标。
    // 目标带是进度胶囊 .pd-dock-bar 的第一行（不是第二张卡片），由 SessionProgressDock 直接渲染；
    // 数据来自同一份 /live·/stream 的 goal 字段，沿用 /control 的 goal-* 协议，不新增接口。
    // -----------------------------------------------------------------------
    function goalNebSvg() {
      return h('svg', { className: 'pd-gb-neb', viewBox: '0 0 18 18', 'aria-hidden': true },
        h('circle', { cx: 9, cy: 9, r: 2.2 }),
        h('circle', { cx: 9, cy: 2.8, r: 1.35 }),
        h('circle', { cx: 14.4, cy: 5.9, r: 1.25 }),
        h('circle', { cx: 14.4, cy: 12.1, r: 1.35 }),
        h('circle', { cx: 9, cy: 15.2, r: 1.2 }),
        h('circle', { cx: 3.6, cy: 12.1, r: 1.3 }),
        h('circle', { cx: 3.6, cy: 5.9, r: 1.25 }))
    }

    function goalChevSvg() {
      return h('svg', { className: 'pd-gb-chev', viewBox: '0 0 12 12', 'aria-hidden': true },
        h('path', { d: 'M2.2 4.4 6 8.2l3.8-3.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function goalMoreSvg() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true },
        h('circle', { cx: 5, cy: 12, r: 1.7 }), h('circle', { cx: 12, cy: 12, r: 1.7 }), h('circle', { cx: 19, cy: 12, r: 1.7 }))
    }

    // 菜单项图标：edit 铅笔 / sliders 滑杆 / trash 垃圾桶 / warn 警示三角。
    function goalMenuIcon(name) {
      if (name === 'edit') {
        return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M12 20h9' }), h('path', { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z' }))
      }
      if (name === 'sliders') {
        return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', 'aria-hidden': true },
          h('line', { x1: 4, y1: 8, x2: 20, y2: 8 }), h('line', { x1: 4, y1: 16, x2: 20, y2: 16 }),
          h('circle', { cx: 9, cy: 8, r: 2.2, fill: 'var(--pd-card, #0c1526)' }), h('circle', { cx: 15, cy: 16, r: 2.2, fill: 'var(--pd-card, #0c1526)' }))
      }
      if (name === 'trash') {
        return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M3 6h18' }), h('path', { d: 'M8 6V4h8v2' }), h('path', { d: 'M6 6l1 14h10l1-14' }), h('path', { d: 'M10 11v6M14 11v6' }))
      }
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M12 3 2 21h20L12 3Z' }), h('line', { x1: 12, y1: 10, x2: 12, y2: 15 }), h('circle', { cx: 12, cy: 18, r: 0.7, fill: 'currentColor' }))
    }

    // -----------------------------------------------------------------------
    // 插件入口
    // -----------------------------------------------------------------------

    function injectStyles() {
      if (typeof document === 'undefined') return function () {}
      try {
        if (typeof styles !== 'undefined' && styles && typeof styles.insert === 'function') {
          var d = styles.insert(CSS)
          return typeof d === 'function' ? d : function () {}
        }
      } catch (e) {
        // 落到下面的 <style> 注入
      }
      var el = document.getElementById('dsh-session-progress-style')
      if (!el) {
        el = document.createElement('style')
        el.id = 'dsh-session-progress-style'
        document.head.appendChild(el)
      }
      // 热更新时复用同一个样式标签，但内容必须刷新，否则新增/修改的样式不会生效。
      el.textContent = CSS
      // 插件停用/卸载时移除我们自己插入的样式标签，原生任务清单的隐藏规则随样式一起消失。
      return function () {
        try {
          if (el && el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el)
        } catch (e) { /* ignore */ }
      }
    }

    return {
      name: 'dsh-session-progress',
      inject: ['slots'],
      apply(ctx) {
        try {
          ctx.effect(function () {
            return injectStyles()
          }, 'session-progress: styles')
        } catch (e) {
          console.warn('[dsh-session-progress] 样式注入失败', e)
        }

        // 每轮结束在对话流末尾给出显式提示条（本轮结束 / 已交付 / 出错）；不依赖进度条是否展开。
        try {
          ctx.slots.inject('conversation.chat.turnTail', function () {
            return ctx.slots.register({
              name: 'conversation.chat.turnTail',
              id: 'session-progress-turn-end',
              order: 30,
              inject: function (sessionId) { return { sessionId: sessionId } }
            }, TurnEndTail)
          })
        } catch (e) {
          console.error('[dsh-session-progress] 本轮结束提示条注册失败', e)
        }

        // 对话页输入区上方的独立进度条：读取真实会话实况，自适应绘制进展线。
        try {
          ctx.slots.inject('conversation.input.dock', function () {
            return ctx.slots.register({
              name: 'conversation.input.dock',
              id: 'session-progress-dock',
              order: 20,
              inject: function (sessionId) { return { sessionId: sessionId } }
            }, SessionProgressDock)
          })
        } catch (e) {
          console.error('[dsh-session-progress] 进度条注册失败', e)
        }

      }
    }
  }
})
