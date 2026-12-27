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
    function postControl(sid, action) {
      return fetch(apiUrl('/control'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId: sid, action: action })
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
      { key: 'ink', label: '墨蓝', swatch: '#3b82f6', desc: '深蓝底 + 冰蓝点缀' },
      { key: 'paper', label: '暖纸', swatch: '#e7d7bd', desc: '浅色纸张质感，适合白天' },
      { key: 'forest', label: '松林', swatch: '#10b981', desc: '墨绿底 + 薄荷绿' },
      { key: 'dusk', label: '暮霞', swatch: '#a855f7', desc: '深紫底 + 霞光紫' }
    ]
    var PREF_TOGGLES = [
      { key: 'showEta', label: '预计完成时刻' },
      { key: 'showComplexity', label: '任务复杂度' },
      { key: 'showNodeTimes', label: '节点时间' },
      { key: 'showAgents', label: '子智能体' },
      { key: 'showTelemetry', label: '本轮遥测' },
      { key: 'showHealth', label: '健康信号' },
      { key: 'takeover', label: '接管任务清单' }
    ]
    // 当前「可见且启用接管」的进度条实例数；最后一个实例卸载/隐藏时才撤销原生任务清单的隐藏标记。
    var takeoverOwners = 0

    function isThemeKey(key) {
      for (var i = 0; i < THEMES.length; i++) if (THEMES[i].key === key) return true
      return false
    }

    function loadPrefs() {
      var out = { theme: 'auto', showEta: true, showComplexity: true, showNodeTimes: true, showAgents: true, showTelemetry: true, showHealth: true, takeover: true, collapsed: false }
      try {
        var raw = window.localStorage.getItem(PREFS_KEY)
        if (!raw) return out
        var p = JSON.parse(raw)
        if (p && typeof p === 'object') {
          if (isThemeKey(p.theme)) out.theme = p.theme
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
    }

    // -----------------------------------------------------------------------
    // 样式（只包含本插件两个挂载点的类名，均为 pd-turn-end* / pd-dock* 前缀）
    // -----------------------------------------------------------------------

    var CSS = `/* ==========================================================================
   DSH 会话进度插件 · 视觉系统 v2（克制 · 清晰 · 有层次的工作台仪表）
   约束：所有变量与选择器都限定在 .pd-dock / .pd-turn-end 自己的子树内，不触碰宿主任何全局样式。
   默认 auto 完全跟随 DSH 主题变量；专有皮肤只在 [data-pd-theme] 上局部覆盖 tokens。
   ========================================================================== */

/* ---------- 对话流里的「本轮结束」提示条（turnTail）：一条安静的收尾注脚 ---------- */
.pd-turn-end{--pd-ok:var(--dsw-alias-state-success-primary,#16a34a);--pd-err:var(--dsw-alias-state-error-primary,#dc2626);--pd-warn:var(--dsw-alias-state-warn-primary,#f59e0b);--pd-text:var(--dsw-alias-label-primary,#111827);--pd-text-2:var(--dsw-alias-label-secondary,#4b5563);--pd-text-3:var(--dsw-alias-label-tertiary,#6b7280);--pd-line:var(--dsw-alias-border-l2,rgba(120,120,120,.18));display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;margin:14px 0 4px;padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--pd-ok) 24%,transparent);background:color-mix(in srgb,var(--pd-ok) 5%,transparent);font-size:11.5px;line-height:1.5;color:var(--pd-text-2)}
.pd-turn-end-bad{border-color:color-mix(in srgb,var(--pd-err) 30%,transparent);background:color-mix(in srgb,var(--pd-err) 6%,transparent)}
.pd-turn-end-hold{border-color:color-mix(in srgb,var(--pd-warn) 36%,transparent);background:color-mix(in srgb,var(--pd-warn) 7%,transparent)}
.pd-turn-end-mute{border-color:var(--pd-line);background:transparent}
.pd-turn-end-glyph{display:inline-flex;align-items:center;justify-content:center;width:17px;height:17px;border-radius:50%;flex:none;font-size:10px;font-weight:700;color:#fff;background:var(--pd-ok)}
.pd-turn-end-bad .pd-turn-end-glyph{background:var(--pd-err)}
.pd-turn-end-hold .pd-turn-end-glyph{background:var(--pd-warn)}
.pd-turn-end-mute .pd-turn-end-glyph{background:var(--pd-text-3)}
.pd-turn-end-title{font-weight:600;letter-spacing:.01em;color:var(--pd-text)}
.pd-turn-end-sep{color:var(--pd-text-3);font-variant-numeric:tabular-nums}
.pd-turn-end-hint{margin-left:auto;color:var(--pd-text-3);font-size:11px}
.pd-turn-end-code{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;font-weight:700;letter-spacing:.02em;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--pd-err) 13%,transparent);color:var(--pd-err);white-space:nowrap}
.pd-turn-end-hold .pd-turn-end-code{background:color-mix(in srgb,var(--pd-warn) 16%,transparent);color:var(--pd-warn)}
.pd-turn-end-mute .pd-turn-end-code{background:color-mix(in srgb,var(--pd-text-3) 16%,transparent);color:var(--pd-text-2)}
.pd-turn-end-concl{flex:1 1 100%;min-width:0;font-size:11px;line-height:1.55;color:var(--pd-text-2);overflow-wrap:anywhere}
.pd-turn-end-btn{flex:none;display:inline-flex;align-items:center;height:24px;padding:0 10px;border-radius:7px;border:1px solid color-mix(in srgb,var(--pd-text-2) 46%,transparent);background:transparent;color:var(--pd-text);font:inherit;font-size:11px;font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;transition:background .2s ease,border-color .2s ease}
.pd-turn-end-btn:hover{background:color-mix(in srgb,var(--pd-ok) 10%,transparent);border-color:color-mix(in srgb,var(--pd-ok) 52%,transparent)}
.pd-turn-end-btn:disabled{opacity:.55;cursor:default}
.pd-turn-end-err{flex:1 1 100%;min-width:0;font-size:10.5px;line-height:1.5;color:var(--pd-err);overflow-wrap:anywhere}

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
  box-sizing:border-box;
  width:calc(100% - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px));
  margin:0 auto;
  animation:pd-dock-rise .26s cubic-bezier(.22,1,.36,1) both;
}
.pd-dock-bar{
  position:relative;box-sizing:border-box;width:100%;
  max-width:calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 0px));
  margin:0 auto;padding:11px 14px;
  border-radius:14px;
  border:1px solid color-mix(in srgb, var(--pd-line) 92%, transparent);
  background:var(--pd-bar-bg, var(--pd-surface, var(--pd-card)));
  box-shadow:var(--pd-bar-shadow, 0 1px 2px rgba(0,0,0,.04), 0 12px 32px -22px rgba(0,0,0,.42));
  -webkit-backdrop-filter:var(--dsw-menu-backdrop-filter, none);backdrop-filter:var(--dsw-menu-backdrop-filter, none);
  color:var(--pd-text);font-size:12.5px;line-height:1.45;
}
@keyframes pd-dock-rise{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
@keyframes pd-dock-pop{0%{transform:scale(.72);opacity:.4}62%{transform:scale(1.06);opacity:1}100%{transform:scale(1)}}
@keyframes pd-dock-pulse{0%{box-shadow:0 0 0 0 color-mix(in srgb, var(--pd-pulse) 46%, transparent)}70%{box-shadow:0 0 0 5px color-mix(in srgb, var(--pd-pulse) 0%, transparent)}100%{box-shadow:0 0 0 0 color-mix(in srgb, var(--pd-pulse) 0%, transparent)}}
@keyframes pd-dock-shimmer{0%{transform:translateX(-100%)}55%,100%{transform:translateX(100%)}}
.pd-dock.is-ok{--pd-pulse:var(--pd-ok)}
.pd-dock.is-err{--pd-pulse:var(--pd-err)}

/* 顶栏：左边是「是谁 + 什么性质」，右边是「现在怎样 + 数字 + 操作」。信息用留白与发丝线分层，不再堆胶囊。 */
.pd-dock-top{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;min-width:0}
.pd-dock-summary{flex:0 1 auto;display:inline-flex;align-items:center;gap:8px;min-width:0;max-width:100%;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.pd-dock-summary:hover .pd-dock-title{color:var(--pd-accent)}
.pd-dock-glyph{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;border-radius:7px;font-size:11.5px;font-weight:800;line-height:1;color:#fff;background:var(--pd-text-3)}
.pd-dock-code-svg{display:block}
.pd-dock-glyph.is-accent{background:var(--pd-accent)}
.pd-dock-glyph.is-ok{background:var(--pd-ok);animation:pd-dock-pop .42s cubic-bezier(.34,1.56,.64,1) both}
.pd-dock-glyph.is-err{background:var(--pd-err)}
.pd-dock-glyph.is-muted{background:var(--pd-text-3)}
.pd-dock-title{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:600;letter-spacing:.005em;color:var(--pd-text);transition:color .2s ease}
/* 任务性质、复杂度：降级为安静的辅助文字，用左侧发丝线与标题分隔 */
.pd-dock-basis{flex:none;font-size:10.5px;font-weight:600;line-height:1.5;letter-spacing:.02em;padding:1px 0 1px 10px;border:0;border-radius:0;box-shadow:inset 1px 0 0 color-mix(in srgb,var(--pd-line) 130%, transparent);color:var(--pd-text-3);background:transparent;white-space:nowrap}
.pd-dock-complexity{flex:none;display:inline-flex;align-items:center;gap:3px;font-size:10.5px;font-weight:600;line-height:1.5;padding:1px 0;border:0;border-radius:0;color:var(--pd-text-3);background:transparent;white-space:nowrap}
.pd-dock-complexity.is-complex{color:var(--pd-accent)}
.pd-dock-complexity.is-heavy{color:var(--pd-warn)}
.pd-dock-meta{margin-left:auto;flex:none;display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:3px 9px;font-size:11.5px;color:var(--pd-text-3);white-space:nowrap;font-variant-numeric:tabular-nums;min-width:0;max-width:100%}
.pd-dock-actions{display:inline-flex;align-items:center;gap:3px;flex:none}
.pd-dock-state{display:inline-flex;align-items:center;gap:6px;font-weight:600;color:var(--pd-text-2)}
.pd-dock-state::before{content:'';width:6px;height:6px;border-radius:50%;flex:none;background:currentColor}
.pd-dock-state.is-ok{color:var(--pd-ok)}
.pd-dock-state.is-err{color:var(--pd-err)}
.pd-dock-state.is-accent{color:var(--pd-accent)}
.pd-dock-state.is-accent::before{animation:pd-dock-pulse 1.8s ease-out infinite}
.pd-dock-details{color:var(--pd-text-3)}
.pd-dock-agents{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:500;color:var(--pd-text-3);padding:0;border:0;border-radius:0;background:transparent;white-space:nowrap;font-variant-numeric:tabular-nums}
.pd-dock-agents::before{content:'';width:5px;height:5px;border-radius:50%;flex:none;background:var(--pd-ok)}
.pd-dock-agents.is-idle{color:var(--pd-text-3)}
.pd-dock-agents.is-idle::before{background:var(--pd-text-3)}
/* 预计时间与百分比是运行中的焦点信息：用强调色与字重体现，而不是再加一层底色 */
.pd-dock-eta{display:inline-flex;align-items:center;font-size:11px;font-weight:600;color:var(--pd-text-3);padding:0;border:0;border-radius:0;background:transparent;font-variant-numeric:tabular-nums;white-space:nowrap}
.pd-dock.is-running .pd-dock-eta{color:var(--pd-accent)}
.pd-dock-pct{min-width:40px;text-align:right;font-weight:700;font-size:15px;letter-spacing:-.02em;color:var(--pd-text);font-variant-numeric:tabular-nums}
.pd-dock-gear{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--pd-text-3);font:inherit;font-size:13px;line-height:1;cursor:pointer;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-gear:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-gear[aria-expanded="true"]{color:var(--pd-accent);border-color:color-mix(in srgb,var(--pd-accent) 34%,transparent);background:color-mix(in srgb,var(--pd-accent) 10%,transparent)}
.pd-dock-collapse{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--pd-text-3);cursor:pointer;transition:color .2s ease,background .2s ease}
.pd-dock-collapse:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-collapse svg{display:block;transition:transform .2s ease}
.pd-dock.is-collapsed .pd-dock-collapse svg{transform:rotate(180deg)}
.pd-dock.is-collapsed .pd-dock-bar{padding:7px 12px}
.pd-dock.is-collapsed .pd-dock-title{font-size:12.5px}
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
.pd-dock-stage{position:relative;display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:280px;font-size:11.5px;font-weight:500;line-height:1.2;color:var(--pd-text-3);white-space:nowrap;transition:color .3s ease}
.pd-dock-stages:not([data-line-kind="plan"]) .pd-dock-stage + .pd-dock-stage::before{content:'';flex:none;width:14px;height:1px;background:color-mix(in srgb,var(--pd-line) 130%,transparent)}
.pd-dock-stage-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pd-dock-stage-time{flex:none;font-size:10px;font-weight:500;line-height:1.2;color:var(--pd-text-3);opacity:.8;font-variant-numeric:tabular-nums}
.pd-dock-stage.is-current .pd-dock-stage-time{color:var(--pd-accent);font-weight:600;opacity:1}
.pd-dock.is-ok .pd-dock-stage.is-current .pd-dock-stage-time{color:var(--pd-ok)}
.pd-dock.is-err .pd-dock-stage.is-current .pd-dock-stage-time{color:var(--pd-err)}
.pd-dock-stage.is-done .pd-dock-stage-time{opacity:.62}
.pd-dock-stage-dot{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;flex:none;font-size:9px;font-weight:700;line-height:1;border:1.5px solid color-mix(in srgb,var(--pd-text) 22%,transparent);color:var(--pd-text-3);background:transparent;transition:background .3s ease,color .3s ease,border-color .3s ease,box-shadow .3s ease}
.pd-dock-stage.is-done{color:var(--pd-text-2)}
.pd-dock-stage.is-done .pd-dock-stage-dot{background:color-mix(in srgb,var(--pd-accent) 15%,transparent);border-color:transparent;color:var(--pd-accent)}
.pd-dock-stage.is-current{color:var(--pd-text);font-weight:600}
.pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-accent);border-color:transparent;color:#fff;box-shadow:0 0 0 3px color-mix(in srgb,var(--pd-accent) 18%,transparent)}
.pd-dock.is-running .pd-dock-stage.is-current .pd-dock-stage-dot{animation:pd-dock-pulse 2s ease-out infinite}
.pd-dock.is-ok .pd-dock-stage.is-current .pd-dock-stage-dot,.pd-dock.is-ok .pd-dock-stage.is-done .pd-dock-stage-dot{background:var(--pd-ok)}
.pd-dock.is-ok .pd-dock-stage.is-done .pd-dock-stage-dot{background:color-mix(in srgb,var(--pd-ok) 15%,transparent);color:var(--pd-ok)}
.pd-dock.is-err .pd-dock-stage.is-current .pd-dock-stage-dot{background:var(--pd-err)}
.pd-dock-foot-note{margin-left:auto;flex:0 1 auto;min-width:0;font-size:11px;color:var(--pd-text-3);line-height:1.5;font-variant-numeric:tabular-nums;white-space:normal;overflow-wrap:anywhere}

/* ---------- 任务清单版式（计划型进展线）：从「卡片墙」改为一份有主次的清单 ----------
   已完成：淡底勾选，退到背景；进行中：整行浅强调底 + 左侧 2px 色条，一眼定位；待办：空心序号，安静。 */
.pd-dock-stages[data-line-kind="plan"]{flex:1 1 100%;display:flex;flex-direction:column;align-items:stretch;gap:1px;width:100%;min-width:0;margin-top:3px}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage{display:flex;align-items:flex-start;gap:9px;min-width:0;max-width:none;width:100%;padding:5px 8px;border-radius:8px;border:0;background:transparent;white-space:normal;font-size:12px;font-weight:500;line-height:1.5;color:var(--pd-text-3);transition:background .2s ease,color .2s ease}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage:hover{background:var(--pd-soft)}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage-dot{margin-top:1px;width:17px;height:17px;font-size:9.5px;background:transparent;border:1.5px solid color-mix(in srgb,var(--pd-text) 22%,transparent);color:var(--pd-text-3);box-shadow:none}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage-label{flex:1 1 auto;min-width:0;overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere;font-size:12px;line-height:1.5}
.pd-dock-stages[data-line-kind="plan"] .pd-dock-stage-time{flex:none;margin-left:6px;padding-top:1.5px;font-size:10.5px}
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
.pd-dock-foot:has(.pd-dock-stages[data-line-kind="plan"]) .pd-dock-foot-note{flex:1 1 100%;margin:3px 0 0;padding:8px 8px 0;border-top:1px solid color-mix(in srgb,var(--pd-line) 80%,transparent);font-size:11px;line-height:1.5;color:var(--pd-text-3)}

/* 展开 / 收起任务清单：低调的文字按钮 + 自绘小箭头，不再是又一个胶囊 */
.pd-dock-moretasks{flex:none;align-self:flex-start;display:inline-flex;align-items:center;gap:5px;height:24px;margin-top:2px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--pd-accent);font:inherit;font-size:11.5px;font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;transition:background .2s ease,color .2s ease}
.pd-dock-moretasks::after{content:'';width:5px;height:5px;margin-top:-2px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);transition:transform .2s ease,margin .2s ease}
.pd-dock-moretasks[aria-expanded="true"]::after{transform:rotate(-135deg);margin-top:2px}
.pd-dock-moretasks:hover{background:color-mix(in srgb,var(--pd-accent) 9%,transparent)}

/* ---------- 皮肤：只覆盖局部 tokens，每套皮肤有自己的表面、层次与语气 ---------- */
.pd-dock[data-pd-theme="ink"]{--pd-accent:#6ea8ff;--pd-ok:#3ddc97;--pd-warn:#fbbf24;--pd-err:#f87171;--pd-card:#101b2e;--pd-text:#e8eefb;--pd-text-2:#aebfd8;--pd-text-3:#7f93b0;--pd-line:rgba(148,163,184,.22);--pd-surface:var(--pd-card);--pd-bar-bg:linear-gradient(165deg,#12213a 0%,#0d1728 100%);--pd-bar-shadow:0 18px 44px -24px rgba(2,8,23,.9), inset 0 1px 0 rgba(255,255,255,.04)}
.pd-dock[data-pd-theme="paper"]{--pd-accent:#2f6fed;--pd-ok:#17803d;--pd-warn:#b45309;--pd-err:#b91c1c;--pd-card:#faf6ee;--pd-text:#221f1b;--pd-text-2:#57534e;--pd-text-3:#8a8175;--pd-line:rgba(120,100,70,.24);--pd-surface:var(--pd-card);--pd-bar-bg:linear-gradient(165deg,#fdfaf3 0%,#f5eee1 100%);--pd-bar-shadow:0 16px 36px -24px rgba(80,60,30,.55), inset 0 1px 0 rgba(255,255,255,.6)}
.pd-dock[data-pd-theme="forest"]{--pd-accent:#46d39a;--pd-ok:#4ade80;--pd-warn:#facc15;--pd-err:#fb7185;--pd-card:#0c1f1a;--pd-text:#e6f6ef;--pd-text-2:#a7cdbd;--pd-text-3:#799f90;--pd-line:rgba(140,220,190,.2);--pd-surface:var(--pd-card);--pd-bar-bg:linear-gradient(165deg,#102a23 0%,#081814 100%);--pd-bar-shadow:0 18px 44px -24px rgba(2,14,10,.9), inset 0 1px 0 rgba(255,255,255,.04)}
.pd-dock[data-pd-theme="dusk"]{--pd-accent:#c49bff;--pd-ok:#4ade80;--pd-warn:#fbbf24;--pd-err:#fb7185;--pd-card:#1a1230;--pd-text:#f2eaff;--pd-text-2:#c9b9e6;--pd-text-3:#9786b8;--pd-line:rgba(196,170,255,.22);--pd-surface:var(--pd-card);--pd-bar-bg:linear-gradient(165deg,#241838 0%,#150e26 100%);--pd-bar-shadow:0 18px 44px -24px rgba(12,4,28,.9), inset 0 1px 0 rgba(255,255,255,.05)}

/* ---------- 设置面板：卡片内一块安静的抽屉 ---------- */
.pd-dock-settings{margin-top:10px;padding:11px 12px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--pd-line) 82%,transparent);background:var(--pd-soft);display:flex;flex-direction:column;gap:9px;color:var(--pd-text-2);font-size:11.5px}
.pd-dock-settings-row{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 12px;min-width:0}
.pd-dock-settings-key{flex:none;min-width:56px;font-size:10.5px;font-weight:600;letter-spacing:.04em;line-height:26px;color:var(--pd-text-3)}
.pd-dock-themes,.pd-dock-toggles{display:flex;flex-wrap:wrap;gap:4px;min-width:0}
.pd-dock-theme,.pd-dock-toggle{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--pd-text-2);font:inherit;font-size:11.5px;line-height:1;cursor:pointer;white-space:nowrap;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-theme:hover,.pd-dock-toggle:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-theme[aria-checked="true"]{color:var(--pd-text);font-weight:600;border-color:color-mix(in srgb,var(--pd-accent) 52%,transparent);background:color-mix(in srgb,var(--pd-accent) 11%,transparent)}
.pd-dock-swatch{width:11px;height:11px;border-radius:50%;flex:none;box-shadow:inset 0 0 0 1px rgba(127,127,127,.35)}
.pd-dock-toggle.is-on{color:var(--pd-text);background:color-mix(in srgb,var(--pd-accent) 9%,transparent)}
.pd-dock-toggle-mark{display:inline-flex;align-items:center;justify-content:center;width:13px;height:13px;border-radius:4px;flex:none;border:1px solid color-mix(in srgb,var(--pd-text-3) 62%,transparent);font-size:9px;line-height:1;font-weight:800}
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
.pd-dock-stat{display:inline-flex;align-items:baseline;gap:4px;height:22px;padding:0 8px;border-radius:7px;border:1px solid color-mix(in srgb,var(--pd-line) 72%,transparent);background:var(--pd-soft);color:var(--pd-text-2);font-size:11px;line-height:22px;white-space:nowrap;font-variant-numeric:tabular-nums}
.pd-dock-stat-key{font-size:10px;font-weight:600;letter-spacing:.03em;color:var(--pd-text-3)}
.pd-dock-stat-val{font-weight:650;color:var(--pd-text)}
.pd-dock-stat-sub{font-size:10px;color:var(--pd-text-3)}
.pd-dock-stat.is-err{border-color:color-mix(in srgb,var(--pd-err) 36%,transparent);background:color-mix(in srgb,var(--pd-err) 9%,transparent);color:var(--pd-err)}
.pd-dock-stat.is-err .pd-dock-stat-val,.pd-dock-stat.is-err .pd-dock-stat-sub{color:var(--pd-err)}

/* ---------- 健康徽标与提醒信号 ---------- */
.pd-dock-health{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 7px;border-radius:6px;border:1px solid transparent;font-size:10.5px;font-weight:600;line-height:1;white-space:nowrap}
.pd-dock-health-dot{width:5px;height:5px;border-radius:50%;background:currentColor;flex:none}
.pd-dock-health.is-good{color:var(--pd-ok);background:color-mix(in srgb,var(--pd-ok) 9%,transparent);border-color:color-mix(in srgb,var(--pd-ok) 24%,transparent)}
.pd-dock-health.is-notice{color:var(--pd-warn);background:color-mix(in srgb,var(--pd-warn) 11%,transparent);border-color:color-mix(in srgb,var(--pd-warn) 32%,transparent)}
.pd-dock-health.is-risk{color:var(--pd-err);background:color-mix(in srgb,var(--pd-err) 11%,transparent);border-color:color-mix(in srgb,var(--pd-err) 36%,transparent)}
.pd-dock-signals{display:flex;flex-wrap:wrap;gap:5px 6px;margin-top:8px;min-width:0}
.pd-dock-signal{display:inline-flex;align-items:center;gap:6px;min-height:24px;max-width:100%;padding:3px 9px;border-radius:7px;border:1px solid color-mix(in srgb,var(--pd-line) 72%,transparent);background:var(--pd-soft);color:var(--pd-text-2);font-size:11px;line-height:1.45;overflow-wrap:anywhere}
.pd-dock-signal-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.pd-dock-signal-label{font-weight:650;white-space:nowrap}
.pd-dock-signal-detail{color:var(--pd-text-3);font-size:10.5px}
.pd-dock-signal.is-warn{color:var(--pd-warn);border-color:color-mix(in srgb,var(--pd-warn) 34%,transparent);background:color-mix(in srgb,var(--pd-warn) 8%,transparent)}
.pd-dock-signal.is-danger{color:var(--pd-err);border-color:color-mix(in srgb,var(--pd-err) 38%,transparent);background:color-mix(in srgb,var(--pd-err) 8%,transparent)}
.pd-dock-signal.is-warn .pd-dock-signal-detail,.pd-dock-signal.is-danger .pd-dock-signal-detail{color:currentColor;opacity:.82}
.pd-dock-signal.is-info{color:var(--pd-text-2)}

/* ---------- 复制进展摘要按钮：与设置齿轮同尺寸、同气质 ---------- */
.pd-dock-copy{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--pd-text-3);font:inherit;line-height:1;cursor:pointer;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-copy:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-copy.is-copied{color:var(--pd-ok);border-color:color-mix(in srgb,var(--pd-ok) 34%,transparent);background:color-mix(in srgb,var(--pd-ok) 10%,transparent)}

/* ---------- 子智能体逐个进度：每个成员一张小卡，带迷你进度条 ---------- */
.pd-dock-agents-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:6px;margin-top:9px;min-width:0}
.pd-dock-agent{display:flex;flex-direction:column;gap:5px;min-width:0;padding:7px 9px 8px;border-radius:8px;border:1px solid color-mix(in srgb,var(--pd-line) 78%,transparent);background:var(--pd-soft)}
.pd-dock-agent.is-active{border-color:color-mix(in srgb,var(--pd-accent) 42%,transparent);background:color-mix(in srgb,var(--pd-accent) 6%,transparent)}
.pd-dock-agent.is-idle{opacity:.72}
.pd-dock-agent-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.pd-dock-agent-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;font-weight:650;color:var(--pd-text)}
.pd-dock-agent-meta{flex:none;font-size:10.5px;color:var(--pd-text-3);white-space:nowrap;font-variant-numeric:tabular-nums}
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
.pd-dock-ctl-btn{display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 9px;border-radius:7px;border:1px solid color-mix(in srgb,var(--pd-line) 88%,transparent);background:transparent;color:var(--pd-text-2);font:inherit;font-size:11px;font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;transition:color .2s ease,background .2s ease,border-color .2s ease}
.pd-dock-ctl-btn:hover{color:var(--pd-text);background:var(--pd-soft-strong)}
.pd-dock-ctl-btn:disabled{opacity:.5;cursor:default}
.pd-dock-ctl-btn.is-pause{color:var(--pd-warn);border-color:color-mix(in srgb,var(--pd-warn) 44%,transparent)}
.pd-dock-ctl-btn.is-pause:hover:not(:disabled){background:color-mix(in srgb,var(--pd-warn) 11%,transparent)}
.pd-dock-ctl-btn.is-term{color:var(--pd-err);border-color:color-mix(in srgb,var(--pd-err) 44%,transparent)}
.pd-dock-ctl-btn.is-term:hover:not(:disabled){background:color-mix(in srgb,var(--pd-err) 10%,transparent)}
.pd-dock-ctl-btn.is-cont{color:var(--pd-accent);border-color:color-mix(in srgb,var(--pd-accent) 48%,transparent);background:color-mix(in srgb,var(--pd-accent) 10%,transparent)}
.pd-dock-ctl-btn.is-cont:hover:not(:disabled){background:color-mix(in srgb,var(--pd-accent) 16%,transparent)}
.pd-dock-ctl-err{flex:none;max-width:240px;font-size:10.5px;line-height:1.4;color:var(--pd-err);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pd-dock-diag{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin-top:9px;padding:7px 9px;border-radius:8px;border:1px solid color-mix(in srgb,var(--pd-err) 34%,transparent);background:color-mix(in srgb,var(--pd-err) 7%,transparent);font-size:11px;line-height:1.5;color:var(--pd-text-2);min-width:0}
.pd-dock-diag.is-warn{border-color:color-mix(in srgb,var(--pd-warn) 38%,transparent);background:color-mix(in srgb,var(--pd-warn) 8%,transparent)}
.pd-dock-diag.is-mute{border-color:color-mix(in srgb,var(--pd-line) 82%,transparent);background:var(--pd-soft)}
.pd-dock-diag-code{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;font-weight:700;letter-spacing:.02em;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--pd-err) 14%,transparent);color:var(--pd-err);white-space:nowrap}
.pd-dock-diag.is-warn .pd-dock-diag-code{background:color-mix(in srgb,var(--pd-warn) 16%,transparent);color:var(--pd-warn)}
.pd-dock-diag.is-mute .pd-dock-diag-code{background:var(--pd-soft-strong);color:var(--pd-text-2)}
.pd-dock-diag-title{font-weight:650;color:var(--pd-text);white-space:nowrap}
.pd-dock-diag-verdict{flex:none;margin-left:auto;font-size:10px;font-weight:700;padding:1px 7px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
.pd-dock-diag-verdict.is-retry{color:var(--pd-warn)}
.pd-dock-diag-verdict.is-fix{color:var(--pd-err)}
.pd-dock-diag-verdict.is-ok{color:var(--pd-ok)}
.pd-dock-diag-line{flex:1 1 100%;min-width:0;overflow-wrap:anywhere}
.pd-dock-diag-key{font-weight:600;color:var(--pd-text-3);margin-right:4px}

html[data-dsh-progress-owns-todos="1"] [data-testid="todo-panel"]{display:none !important}`
    // -----------------------------------------------------------------------
    // 本轮结束提示条：挂在对话流每一轮的末尾（conversation.chat.turnTail）。
    // 每轮结束都在消息流里显式提示一次「本轮结束 / 已交付 / 出错」，无需用户另行查看进度条。
    // -----------------------------------------------------------------------
    function TurnEndTail(props) {
      var sid = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      var turnNo = props && props.turn && typeof props.turn.turn === 'number' ? props.turn.turn : null
      var sData = React.useState(null), data = sData[0], setData = sData[1]
      var sBusy = React.useState(''), busy = sBusy[0], setBusy = sBusy[1]
      var sErr = React.useState(''), ctlErr = sErr[0], setCtlErr = sErr[1]
      var sReload = React.useState(0), reload = sReload[0], setReload = sReload[1]
      var sResumed = React.useState(false), resumed = sResumed[0], setResumed = sResumed[1]
      var sLive = React.useState(null), liveSnap = sLive[0], setLive = sLive[1]
      var aliveRef = React.useRef(true)
      var key = sid + '|' + (turnNo == null ? '' : turnNo)
      var keyRef = React.useRef('')
      React.useEffect(function () {
        aliveRef.current = true
        return function () { aliveRef.current = false }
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
      var superseded = resumed || !!(snap && (
        (snap.state === 'running' && (snapTurn == null || snapTurn >= turnNo))
        || (snapTurn != null && snapTurn > turnNo)))
      if (superseded) return null
      var st = liveNormalize(live.state)
      var bad = liveBad(st)
      if (st === 'running') return null
      var diag = diagOf(live)
      var control = data.control
      var canContinue = !!(control && control.canContinue)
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
        : ((bad || st === 'stopped' || st === 'terminated') && control && control.canContinue === false && control.canControl !== false ? '会话已恢复运行：等待本轮完成即可'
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
      return h('div', { className: cx('pd-turn-end', bad && 'pd-turn-end-bad', st === 'stopped' && 'pd-turn-end-hold', st === 'terminated' && 'pd-turn-end-mute'), role: 'status', 'data-turn': String(turnNo), 'data-state': st || '' },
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

    /** 本轮子智能体汇总（来自服务端 live.agents；旧服务端没有就不显示）。 */
    function dockAgents(live) {
      if (!live || !Array.isArray(live.agents) || !live.agents.length) return null
      var total = live.agents.length
      var active = 0
      var lines = []
      for (var i = 0; i < total; i++) {
        var a = live.agents[i] && typeof live.agents[i] === 'object' ? live.agents[i] : {}
        if (a.active) active++
        var label = typeof a.label === 'string' && a.label ? a.label : '子智能体'
        var st = typeof a.stateLabel === 'string' && a.stateLabel ? a.stateLabel : ''
        var pct = typeof a.percent === 'number' ? ' ' + Math.round(a.percent) + '%' : ''
        lines.push(label + ' · ' + (st || '进行中') + pct)
      }
      return {
        total: total,
        active: active,
        text: total + ' 个子智能体' + (active ? ' · ' + active + ' 运行中' : ''),
        title: '本轮子智能体：\n' + lines.join('\n')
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
      var aliveRef = React.useRef(true)
      var refreshRef = React.useRef(null)
      var ctlErrTimer = React.useRef(null)
      var copyTimer = React.useRef(null)

      React.useEffect(function () {
        return function () {
          if (copyTimer.current) { clearTimeout(copyTimer.current); copyTimer.current = null }
          if (ctlErrTimer.current) { clearTimeout(ctlErrTimer.current); ctlErrTimer.current = null }
        }
      }, [])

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
          publishLive(sid, d && d.ok === true ? d : null)
          if (!d || d.ok !== true) { setData({ sid: sid, live: null, title: '', control: null }); setControl(null); return }
          setData({
            sid: sid,
            live: d.live && typeof d.live === 'object' ? d.live : null,
            title: typeof d.title === 'string' ? d.title : '',
            control: d.control && typeof d.control === 'object' ? d.control : null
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

      if (!sid || !data || data.sid !== sid) return null
      var live = data.live && typeof data.live === 'object' ? data.live : null
      // 没有真实会话活动就隐藏：空白新会话上不挂空进度条，等本轮真正开始后再出现。
      if (!live || !live.state || live.state === 'empty') return null
      var state = liveNormalize(live.state)
      var tone = liveTone(state)
      var toneClass = 'is-' + tone
      var stateText = dockStateText(live, state)
      var percent = state === 'delivered' ? 100 : clampPct(live.percent)
      var basisText = '实况进展'
      var basisTitle = '进度来自当前真实会话的本轮实况（待办完成度 / 阶段基数 / 交付物），不读演示数据，不依赖其他插件'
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
      var agentsInfo = prefs.showAgents !== false ? dockAgents(live) : null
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
        if (next) setSettingsOpen(false)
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
        'data-session': sid,
        'data-state': state || '',
        'data-pd-theme': prefs.theme || 'auto',
        'data-collapsed': collapsed ? 'true' : 'false'
      },
      h('div', { className: 'pd-dock-bar', role: 'group', 'aria-label': '会话进度' },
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
          collapsed ? null : h('span', { className: 'pd-dock-basis', title: basisTitle }, basisText),
          !collapsed && complexityChip ? h('span', { className: 'pd-dock-complexity is-' + complexityChip.key, title: complexityChip.title, 'data-complexity': complexityChip.key }, '复杂度 · ' + complexityChip.label) : null,
          h('span', { className: 'pd-dock-meta' },
            h('span', { className: cx('pd-dock-state', toneClass) }, stateText),
            showHealth ? h('span', {
              className: 'pd-dock-health is-' + (health.level || 'good'),
              'data-health': health.level || 'good',
              'data-health-score': health.score == null ? undefined : health.score,
              title: healthSignals.length
                ? healthSignals.map(function (s) { return (s.label || '') + (s.detail ? '：' + s.detail : '') }).join('\n')
                : '本轮未发现异常信号',
            },
              h('span', { className: 'pd-dock-health-dot', 'aria-hidden': true }),
              health.level === 'good' || !healthSignals.length
                ? '状态良好'
                : (healthSignals[0].label || '需关注') + (healthSignals.length > 1 ? ' +' + (healthSignals.length - 1) : '')
            ) : null,
            details.length ? h('span', { className: 'pd-dock-details' }, details.join(' · ')) : null,
            !collapsed && agentsInfo ? h('span', { className: cx('pd-dock-agents', !agentsInfo.active && 'is-idle'), title: agentsInfo.title, 'data-agents': agentsInfo.total }, agentsInfo.text) : null,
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
      ))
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
