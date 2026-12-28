# 更新日志

本项目的所有重要变更都会记录在此文件中。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.7.2] - 2026-12-29

### 变更

- **插件市场介绍图**：新增 `dsh-session-progress/screenshots.json`，按顺序声明 `docs/screenshots/01-hero.png`（主视觉）、`02-states.png`（目标带四种形态）、`03-themes.png`（主题与全局字号）、`04-capabilities.png`（能力总览）4 张 1600×900 真组件渲染图，供 dsh-market 等商店详情页以 App Store 风格展示（规范：`screenshots.json` 放在 `package.json` 旁，1–8 张，路径相对该文件且不得跳出插件目录）。`package.json` 的 `files` 同步加入 `screenshots.json` 与 `docs/screenshots`，`description` 补充目标带、11 套主题（4 静态 + 7 动效）与 8 个显示开关；插件 README 与根 README 增加截图小节、v0.7.2 说明与 88 项测试计数。

### 修复

- **有界缓存**：`createHub()` 的 `eventCache` / `activityCache` / `sessionFileCache` 设上限（`MAX_EVENT_SESSIONS = 24`、`MAX_ACTIVITY_SESSIONS = 64`、`MAX_SESSION_FILE_ENTRIES = 500`），命中时移到末尾、超限从最旧条目淘汰，长跑或多会话不再无限堆积解压后的事件。
- **HTTP 响应加固**：`sendJson` 与 SSE `/stream` 响应统一加 `x-content-type-options: nosniff`；SSE 的 `res.writeHead` 包 try/catch，连接在写头前被断开时直接返回、不再抛未捕获异常；修正 `/control` 路由两行缩进。
- **SSE 回退可恢复**：`/stream` 的 `onVis` 在页面回到前台且无活连接时复位 `streamFails`，后台期间累计超过 3 次的失败不会让实时推送永久停在轮询。
- **auto-resume 重新订阅**：`tryAutoResume` 中宿主 `sessionAutoResume.watch` 流自然结束或报错时，在 `finally` 复位 `autoResumeStarted` / `autoView`（仅当 `autoResumeAbort === ac`，旧 watcher 收尾不覆盖新 watcher），下一次「继续」可重新订阅。
- **严格轮次校验**：`goal-edit` 的 `maxGoalRounds` 只接受数字或纯数字字符串，拒绝 `true`、`[8]` 等被 `Number()` 静默转正的非法类型；仍限制为 1–100000 的整数。

### 测试

- `tests/live.test.mjs` 新增「缓存有界」测试：写入超过 24 个历史会话后逐一会话唤醒并读取，最旧条目被淘汰、再次访问自动重解析且结果正确。
- `tests/control.test.mjs` 新增「auto-resume watcher 自然结束后再次继续会重新订阅」测试（假宿主扩展 `autoResumeEndAfter` 与 `watchStarts` 计数，断言 `watchStarts` 1 → 2）；`POST /control` 契约测试补充 `maxGoalRounds: true` 与 `[8]` 返回 400 `GOAL_INVALID_MAX_ROUNDS`。合计 88 项全部通过（activity 27 / live 6 / dock 35 / control 20）。
- 四张市场介绍图由 `.tmp/render-market.mjs` 用真实 `client.js` 组件与 CSS 在 headless Chrome 中渲染（1600×900），逐张目检无溢出、无截断、右列三主题胶囊正常显示。

## [0.7.1] - 2026-12-28

### 修复

- **七套主题目标带全宽贴边**：`eclipse`（`--_x` = 水平内边距 + 8px、`--_t` = 垂直内边距 + 6px、顶部圆角 `bar-radius × .82 − 1px`）、`abyss`（+9 / +7 / 圆角 +7px）、`velvet`（+9 / +7 / 圆角 +10px）、`celadon`（+7 / +5 / 圆角 `clamp(7px, 基础字号 × .5, 10px) − 1px`）补齐目标带 `.pd-gb` 的贴合规则，`matrix` 补顶部圆角；此前这 5 套主题的目标带左右内缩 7–9px、圆角与胶囊不一致。`design/v1.0-goal-belt.css` 生产部分同步。
- **⋯ 菜单在窄容器与换行时不再压住目标带**：菜单定位由固定 `top:46px` 改为 `--pd-gb-menu-top` / `--pd-gb-menu-right`，由 `placeGoalMenu()` 在开菜单与 `resize` 时按整条目标带的底边与 ⋯ 按钮右缘实测写入 `.pd-dock`；≤820px 及 488px 胶囊宽下实测距目标带 6px、始终在胶囊内。
- **「调高轮次」保存后真正恢复目标**：宿主 `goals.edit` 只改 `objective` / `maxGoalRounds`、不改 `phase` / `activation`；客户端保存成功后自动链一次 `goal-resume`，不再停在 paused；菜单里的「调整最大轮次…」不自动恢复，由「恢复目标」按钮承接。
- **编辑输入框溢出**：`.pd-gb-ta`（`width:100%`）与 `.pd-gb-num` 加 `box-sizing:border-box`。
- **真实激活态**：`data-goal-activation` 由按阶段猜测改为读取 `goal.activation`（`armed` / `disarmed`）。
- **状态重置**：接管开关关闭或重新打开、目标切换时重置编辑态、展开态、菜单与清除确认计时；关闭时不留残留浮层。
- **请求体上限**：`/control` 由 32768 字节提高到 65536 字节并同步 413 文案——`objective` 允许 16000 字符，UTF-8 中文最长 48000 字节，原上限会提前拒绝合法长目标。

### 测试

- `tests/control.test.mjs` 新增第 86 个测试「POST /control 目标动作」：`goal-edit` 只改目标字段并保留阶段、长中文目标通过请求体上限、暂停/恢复幂等且重复调用幂等、清除、轮次耗尽的 409 中文提示、未知会话 404；假宿主的 `goals` 服务补齐 `edit` / `clear` 并遵循真实契约。
- `tests/dock.test.mjs` 的目标带测试改为真实 DSH 语义（`goal-edit` 保留 `phase` / `activation`，单独 `goal-resume` 才解回活动态；「调高轮次」断言 `goal-edit` 后自动跟一发 `goal-resume`），并新增七套主题贴合规则、`--pd-gb-menu-top/right`、`box-sizing` 断言。合计 86 项全部通过（activity 27 / live 5 / dock 35 / control 19）。
- headless Chrome 用真实 `client.js` 组件与 CSS 实测 10 套主题（`ink / forest / dusk / aurora / matrix / chrome / eclipse / abyss / velvet / celadon`）目标带边缘偏差为 0、顶部圆角均比胶囊小 1px；760px 与 520px 容器宽下菜单锚定正常。

### 文档

- 插件 README（v0.7.1 风险整改小节、65536 字节上限、调高轮次动作链、86 项测试）、根 README（v0.7.1 说明、86 项测试）同步；`package.json` 版本 0.7.1；`design/v1.0-goal-belt.css` 同步主题贴合与菜单定位规则。

## [0.7.0] - 2026-12-28

### 变更

- **目标带并入进度胶囊（按 v1.0 定稿重做）**：删除独立的第二张目标卡片——`SessionGoalDock` 组件、`session-progress-goal` 槽位注册、`goalBus` / `publishGoal` / `subscribeGoal` / `goalSnapshot` 与全部 `.pd-goal*` CSS（含 7 套主题的字重/字号覆盖）一并移除。新增全宽目标带 `.pd-gb`，作为 `SessionProgressDock` 的 `.pd-dock-bar` 第一行，与顶栏、进度轨、子智能体卡同属一张卡片（无独立外框、圆角与投影）；`conversation.input.dock` 只保留 `session-progress-dock`（`order:20`）一个注册。
- **目标带样式来自 `design/v1.0-goal-belt.css` 生产部分**：七点星团状态符 `.pd-gb-neb`（进行中呼吸，暂停琥珀，受阻/预算用尽玫红，空闲调暗；reduced-motion 下静止）、单行可展开目标 `.pd-gb-textbtn` / `.pd-gb-label`、状态词 `.pd-gb-state`（仅异常/空闲出现）、轮次 `.pd-gb-rounds` 与 56×3px 细轨 `.pd-gb-rail`（0 轮空轨、>0 轮填充 + 彗核）、`.pd-gb-act` 主按钮（暂停目标 / 恢复目标 / 调高轮次）、`.pd-gb-more` 与 `.pd-gb-menu`（编辑目标… / 调整最大轮次… / 清除目标…）、`.pd-gb.is-editing` 编辑态（`textarea.pd-gb-ta` + `input.pd-gb-num` + 提示 + 取消/保存）、错误 `.pd-gb-err[role=alert]`、安静行 `.pd-gb-quiet`；主题质感：`aurora` 洗色、`matrix` 12px 微点阵、`chrome` 扫光；`focus-visible` 2px 强调描边，容器 ≤820px 换行、≤560px 隐藏细轨、≤380px 隐藏复杂度。
- **目标带行为**：接管开关与隐藏规则不变（`html[data-dsh-progress-owns-goal="1"] [data-goal-bar]{display:none !important}`，多实例引用计数）；目标在而本轮尚无活动（`live` 为 `null`/`empty`）时仍渲染只有目标带 + 「本轮尚无活动 —— 目标仍在进行，下一轮开始后这里会接上实况。」安静行的卡片，忽略 `collapsed` 偏好，不画空顶栏与进度轨，原生条不闪现；收起进度条时目标带与菜单一并收起（并退出编辑态/清错误/清确认计时），原生条继续隐藏；展开状态按 `goal.id` 重置。菜单挂在 `.pd-dock` 内不被卡片裁剪；`Esc` 关菜单并把焦点还回 ⋯ 按钮；`Ctrl+Enter` 保存、`Esc` 取消；空目标禁用保存；清除需在菜单内二次点击「确认清除目标 · 3.5s」；失败保留输入并在 `.pd-gb-err` 显示服务端 `message` 6 秒自动清除。
- **导航与无障碍**：目标带沿用原生按钮语义（`data-goal-action="strip|pause|resume|raise|edit|edit-rounds|clear|clear-confirm|edit-cancel|edit-save"`、菜单 `role="menu"`/`menuitem`、`aria-expanded`、`aria-haspopup`、错误 `role="alert"`）。

### 测试

- `tests/dock.test.mjs` 用三个新测试替换旧的两个独立目标条测试（合计 85 项通过：activity 27 / live 5 / dock 35 / control 18）：①目标带并入进度胶囊：只留一个 dock 注册、接管标记、暂停/恢复走 `/control`、⋯ 菜单与 `Esc`、清除二次确认、关闭接管让位；②受阻态与编辑：星团与状态词、细轨宽度、只提交改动字段的 `goal-edit`、`Ctrl+Enter` / `Esc`、非法输入就地提示、失败显示服务端 `message`；③预算用尽时「调高轮次」直达编辑并聚焦最大轮次、本轮尚无活动时安静行卡片、关闭接管且无实况时不渲染。字体/字重测试改为只覆盖 `.pd-dock` / `.pd-turn-end`，并断言样式表不再含 `.pd-goal`。
- 用最小假 React 运行时 + `vm` 加载真实 `client.js`、嵌入真实 CSS 的渲染脚本（`.tmp/render-impl.mjs`，不入库）输出 10 个状态的真实组件树并由 headless Chrome 截图（`impl-render.png`，1000×2954）目检：aurora 运行中、ink 展开、chrome 暂停、matrix 受阻、ink 预算用尽、编辑中、菜单打开、清除确认、本轮尚无活动、收起均与 v1.0 定稿一致。

### 文档

- 插件 README、根 README 更新为目标带并入进度胶囊的说明、动作表、字号/字重作用范围、容器阈值与 85 项测试；版本号更新为 0.7.0。设计定稿：`design/v1.0-goal-belt.html` / `v1.0-goal-belt.css` / `v1.0-goal-belt-states.html` 与对应 PNG。

## [0.6.9] - 2026-12-28

### 变更

- **顶栏宽容器固定单行**：新增 `@container (min-width: 821px)` 规则，让 `.pd-dock-top` / `.pd-dock-meta` 不换行且状态区不收缩；空间不足只省略任务标题（`overflow:hidden; text-overflow:ellipsis`，悬停 title 看全名）。原 `@container (max-width: 700px)` 调整为 `max-width: 820px`，只有更窄的容器才把状态区换到第二行并左对齐；`max-width: 560px` 仅隐藏复杂度。修复默认桌面宽度（容器 868px）下状态区被整块挤到第二行、悬在中间的问题。
- **删除「实况进展」来源徽标**：它是一枚恒定文案，不承载状态、数字或变化，信息价值为零；删除 `.pd-dock-basis` 基础规则、8 条主题覆盖规则、`basisText` / `basisTitle` 与顶栏渲染。顶栏语境副标签只保留「复杂度」。
- **顶栏移除子智能体汇总芯片**：`.pd-dock-agents` 与 `dockAgents()` 删除，正文的子智能体卡片（`pd-dock-agents-row` / `[data-agent]`）与 `showAgents` 开关不变；汇总芯片与逐卡信息重复且占用约 130–145px。
- **健康徽标仅在有信号时渲染**：顶栏 `[data-health]` 从「无信号显示状态良好」改为仅 `healthSignals.length > 0` 时显示（首条信号 + 其余条数）；正文提醒条不变。
- **明细可悬停看全文**：`.pd-dock-details` 增加 `title` 属性（完整拼接文本）。
- 所有 11 套主题中 `.pd-dock-basis` 相关选择器（含 `matrix` 的圆点 `::before`）一并删除，其它主题规则未动。

### 测试

- `tests/dock.test.mjs` 更新顶栏子智能体芯片与旧服务端断言、语境副标签字体测试（改为只测复杂度与 821/820 容器单行规则）、收起状态断言（不再有依据徽标）、容器查询断言（821/820/560）；新增「健康雷达无异常信号时顶栏不占『状态良好』徽标；有信号才显示徽标与提醒」测试。合计 84 项通过（activity 27 / live 5 / dock 34 / control 18）。

### 文档

- 插件 README、根 README 同步顶栏单行布局、移除实况进展/汇总芯片/状态良好占位、容器查询阈值、84 项测试；版本号更新为 0.6.9。临时实测工具位于 `G:\dsh-progress\.tmp`（不入库）：`dock-fixture.mjs` 用真实 CSS 生成代表性格局，`measure.mjs` 以 headless Chrome 量测，修复后 1000px 视口 dock 912px 时顶栏高 28px 单行、800px 时两行左对齐。

## [0.6.8] - 2026-12-28

### 新增

- **可逆接管原生目标条（GoalBar）**：在 `conversation.input.dock` 槽位新增目标条组件（`id:'session-progress-goal'`，`order:10`），在设置里「接管进行中的目标」开启且会话存在未完成目标时，隐藏原生 `[data-goal-bar]` 并用自有 `.pd-goal` 渲染同一份目标：可展开的完整目标内容、阶段胶囊（进行中 / 已暂停 / 受到阻塞 / 已暂停 · 待恢复）、轮次预算 `roundsStarted / maxGoalRounds` 与进度条、阻塞原因、预算耗尽提示。
- **目标操作**：目标条支持编辑（目标内容 + 最大轮次 1–100000，仅提交改动字段，Ctrl+Enter 保存 / Esc 取消）、暂停、恢复（仅服务端 `canResume` 时显示）、清除（3.5 秒内二次确认）；全部经 `POST /control` 调用宿主公开的 `goals` 服务（`goals.pause / resume / clear / edit`），不碰会话事件、不改宿主源码。
- **HTTP 扩展**：`/live` 与 `/stream` 载荷新增 `goal` 字段（`goalOfSession(sid)`）；`/control` 新增 `goal-pause / goal-resume / goal-clear / goal-edit` 动作与 `objective / maxGoalRounds` 请求字段，请求体上限提升到 32768 字节；目标错误码按 404 / 409 / 400 / 503 映射并带中文可操作提示（轮次预算耗尽时提示先调高最大轮次再恢复）。
- **偏好**：新增 `takeoverGoal`（默认 `true`）；8 个显示开关，字号 / 字重 token 同步作用于 `.pd-goal`。

### 变更

- 进度条与目标条共用一份实时数据（`/live`、`/stream` 的 `goal`），目标被清除、切换到另一目标、组件卸载或关闭接管开关时立即撤销接管标记并恢复原生条；多实例通过模块级引用计数管理标记。
- CSS 新增 `.pd-goal*` 系列样式与 `html[data-dsh-progress-owns-goal="1"] [data-goal-bar]{display:none !important}`。

### 测试

- `tests/dock.test.mjs` 新增目标条渲染与接管、暂停/恢复/清除二次确认、编辑校验与改动字段提交、预算耗尽提示与服务端错误展示测试；合计 83 项通过（activity 27 / live 5 / dock 33 / control 18）。
- 假 `ctx.slots.register` harness 改为同一槽位名保留多个注册（`registrations[name]` 取首个，另按 `name:id` 索引），以容纳同槽位两个 `conversation.input.dock` 组件；控制请求体超限测试的 payload 改为 40000 字节以匹配新上限 32768。

### 文档

- 插件 README、根 README 同步目标条接管、8 个开关、`takeoverGoal` 偏好、HTTP `goal` 字段与 `goal-*` 动作、83 项测试与 32768 字节请求体上限；版本号更新为 0.6.8。

## [0.6.7] - 2026-12-27

### 变更

- **百分比字号再次收敛**：在 v0.6.4 已缩小约 18% 的基础上，默认字号再收小约 14–16%；默认 14px 基准下，基础主题为 12.5px，极光 / 日蚀 / 深海 / 夜莓 / 青瓷为 15.5px，点阵星云为 15px，液态金属为 16.5px。
- 百分比仍沿用各主题的展示字体、字重和层级关系，并继续随宿主字号与全局字号 / 字重设置缩放，不改变其他文字尺寸。

### 测试

- 更新百分比字号 token 回归断言；合计 79 项通过。

## [0.6.6] - 2026-12-27

### 变更

- **语境副标签统一**：`实况进展` 与 `复杂度` 在所有 11 套主题中统一为 UI 无衬线、正体、字重 500、行高 1.5、字距 .04em；主标题和百分比继续保留各自主题的展示字体与层级。
- 新增 `--pd-fs-label` token：`clamp(9.6px, 0.8 × --pd-font-base-host, 14px) × --pd-font-scale`。`--pd-font-base-host` 直接取宿主字号，避免日蚀 / 深海 / 夜莓 / 青瓷对 `--pd-font-base` 的 ±1–2% 局部微调带偏两枚副标签。默认 14px 基准下 11 套主题均为 11.2px，全插件小 / 标准 / 大字号偏好下分别为 10.1 / 11.2 / 12.5px。
- 7 套动效主题不再覆盖两枚副标签的字体族、字号、字重、字形与字距，仅保留颜色、发丝线、点阵圆点等装饰；点阵星云保留低亮进度圆点。

### 测试

- 新增语境副标签回归测试：校验新 token、两枚标签共用基线、主题覆盖边界与点阵星云圆点；合计 79 项通过。

### 文档

- README 与包 README 同步语境副标签字体说明、16 个 `--pd-fs-*` token 与 79 项测试数量。

## [0.6.5] - 2026-12-27

### 新增

- **全局字体设置**：设置面板新增「全局字体」字号（小 / 标准 / 大）与字重（默认跟随主题 / 常规 400 / 中等 550 / 加粗 700），同时作用于进度条与轮末提示条内的全部文字，包括标题、正文、辅助信息、百分比、按钮、设置项、遥测与健康提示，不再只调整百分比。
- 全局字号沿用宿主 `--dsh-content-font-size` 与显示比例，并对 15 个 `--pd-fs-*` token 整体缩放；全局字重统一覆盖两个根节点内文字层，跟随主题时保留各皮肤原有层级。
- 进度条与轮末提示条通过模块级偏好监听同步字号/字重；v0.6.4 的旧偏好键 `pctSize` / `pctWeight` 读取时作为回退，保存后迁移为 `fontSize` / `fontWeight`。

### 测试

- `tests/dock.test.mjs` 扩至 30 项：新增全插件字号 token 缩放、全局字重覆盖、旧字段迁移、非法值回退、CSS 作用域与进度条/轮末提示条同步测试；合计 78 项通过。

### 文档

- 根 `README.md` 与包 `README.md` 同步主题数、测试数、配置表、兼容范围与全局字体说明；包描述改为反映低亮主题与全局字体设置。

## [0.6.4] - 2026-12-27

### 新增

- 设置面板新增「进度数字」一行：百分比字号可选小 / 标准 / 大（×0.86 / ×1 / ×1.18），字重可选默认 / 常规 / 中等 / 加粗；偏好保存后刷新仍生效。

### 变更

- 动效主题的百分比默认字号收敛至原来的约 82%，不再压过任务标题；百分比仍随宿主字号缩放。
- 偏好新增 `pctSize` / `pctWeight`，进度条与轮末提示条内百分比同步更新。

### 测试

- 相关回归测试增至 77 项通过；实机测试了「大 + 加粗」与「小 + 常规」组合。

## [0.6.3] - 2026-12-27

### 变更

- **主题重做**：删除被反馈为刺眼的 `暖纸 paper`；替换观感普通的 `纸刊 editorial`、`午夜场 noir`、`汽水 sorbet`、`青柠信号 acid` 四套初版主题，改为低亮度的 **日蚀 `eclipse`**、**深海 `abyss`**、**夜莓 `velvet`**、**青瓷 `celadon`**，各带独立画布动效、排版与配色。
- **点阵星云 `matrix` 重写**：改为低亮度深靛星空、柔和星云、倾斜粒子星河与缓慢旋转星点，移除规则点阵网格、扫描线与进度前沿亮线；继续支持减少动效时只画静态一帧。
- 四套新主题继续使用 `--pd-fs-*` 与宿主内容字号变量派生字体层级，并共用模块级 rAF 调度、隐藏停帧与离屏跳帧。

### 测试

- 更新主题切换、旧键回退、画布类名、字号变量与网格布局测试；合计 76 项通过，实机核对新主题展开与紧凑状态。

## [0.6.2] - 2026-12-27

### 新增

- 初版新增 `纸刊 editorial`、`午夜场 noir`、`汽水 sorbet`、`青柠信号 acid` 四套主题并加入主题设置网格；该批主题随后在 0.6.3 按视觉反馈整体重做。

### 变更

- 主题设置面板改为自适应网格排列，避免横向空间不足；新主题沿用全局字号变量。

### 测试

- 合计 76 项通过，实机核对主题切换与紧凑状态。

## [0.6.1] - 2026-12-27

### 变更

- **主题字体与显示比例适配**：进度条与轮末提示条跟随宿主文本/代码字体变量与 `--dsh-content-font-size` 派生字号层级；按钮高度、进度轨、图标、间距与圆角按比例缩放，控件字体不再写死像素。
- **布局响应**：进度条宽度对齐输入框并按容器宽度回退次要信息与设置项；新增 `@container` 响应规则，窄分栏与大字号下自动换行。
- **视觉精修与 DSH 0.4.0-rc.1 深度适配**：收敛动效皮肤发光、描边与高亮色；核对 0.4.0-rc.1 宿主服务、槽位、持久化布局与字体变量契约，`engines.dsh` 纳入 0.4.0-rc.1 范围。
- 版本升至 0.6.1，描述与 README 同步。

### 测试

- 新增字体变量回退链、字号比例、宽度公式与容器查询测试；合计 76 项通过。

## [0.6.0] - 2026-12-27

### 变更

- **适配 DSH 0.4.0-rc.1**：按 0.4.0-rc.1 发布包源码逐项核对宿主契约（`sessionController` / agent-loop / `sessionAutoResume` / `goals` / `subagents` / webserver / 会话持久化文件布局 / 客户端槽位与模块表 / 3 个 `--dsh-composer-*` CSS 变量），离线调用无需改动；`package.json` 的 `engines` 增加 `"dsh": ">=0.3.0-rc.5 <0.3.1 || >=0.4.0-rc.1 <0.5.0"`。当前实机运行版本为 0.3.0-rc.5，0.4.0-rc.1 的实机复核待桌面端升级后进行。
- **动效画布性能：共享单 rAF 循环**。`client.js` 新增模块级调度器（`fxJobs` / `fxStep` / `fxSchedule` / `fxRegisterJob`）：所有「极光流 / 点阵星云」进度条共用同一 `requestAnimationFrame` 循环（约 30fps 节流），不再每个画布各起一条；页面隐藏（`visibilitychange`）停帧、回到可见恢复；`IntersectionObserver` 判定离屏的画布跳过绘制；最后一个画布卸载时取消挂起帧并解绑 `visibilitychange`；`prefers-reduced-motion: reduce` 仍只静态绘制一帧；尺寸仅在 `ResizeObserver` / window resize 后重新测量（`sizeDirty`），常规帧不再读 `getBoundingClientRect`。
- 版本升至 0.6.0；描述同步（共享 rAF、隐藏停帧、离屏跳帧、DSH 0.3/0.4 兼容）。

### 测试

- `tests/dock.test.mjs` 新增 3 项性能回归测试（共 26 项，总 74 项）：多画布共享同一个 rAF（一次挂起、一次续排，帧内驱动两个画布各绘制一次，卸载后取消帧并解绑监听）；页面隐藏 `cancelAnimationFrame` / 可见后恢复绘制，以及减少动效模式不建循环；`IntersectionObserver` 离屏画布跳过绘制、回到视口恢复调度。
- 测试 harness 扩展：`loadPlugin` 可注入 `requestAnimationFrame` / `cancelAnimationFrame` / `matchMedia` / `IntersectionObserver`，`document` 监听器可记录与派发（`fireDoc('visibilitychange')`）。

### 文档

- 根 `README.md`、包 `README.md` 同步测试数 71→74（dock 23→26）、兼容范围与验证口径、动效画布共享调度说明；`CHANGELOG.md` 新增本节。

## [0.5.0] - 2026-12-27

### 新增

- **三套独立动效皮肤**（可与原有 5 套配色并存的 `THEMES` 共 8 套，`data-pd-theme` 切换，偏好仍存 `dsh-session-progress:prefs:v1`，白名单校验）：
  - **极光流 `aurora`**：旋转极光边框（`@property --pd-aurora-angle` 驱动 `conic-gradient` 扫光）、进度轨流动光带，以及 `<canvas>` 实时绘制的极光幕布（多层彩色光带 + 星点，2D Canvas 零依赖，按 dock 尺寸与 DPR 自适应）。
  - **点阵星云 `matrix`**：进度轨点阵闪耀、`<canvas>` 实时点阵星云（发光格点 + 扫描波 + 数据雨，亮/暗主题自动切换发光 / 点彩配色）。
  - **液态金属 `chrome`**：金属扫光边框、标题与进度填充的流光渐变，纯 CSS 零画布。
- 画布 `aria-hidden="true"`、`pointer-events:none`，不参与命中测试与无障碍树；`prefers-reduced-motion: reduce` 时停用画布与装饰动画；组件卸载 / 切换到其它主题时取消动画帧并清理；仅极/点阵动效皮肤渲染画布，不改变任何控制按钮、诊断块、轮末提示条与无障碍属性。
- 可编辑预览页 `design/preview/v0.5-skins-preview.html`（直接加载真实 `client.js` 与真实 CSS/画布绘制代码）与实拍图 `design/v0.5-skins-preview.png`。

### 测试

- `tests/dock.test.mjs` 新增 2 项回归测试（共 23 项，总 71 项）：三套动效皮肤正常运行状态下均渲染画布（`aria-hidden`、带绘制内容）、`prefers-reduced-motion` 时可正常渲染不报错、暂停态仍出现「继续」按钮与诊断块且不出现「暂停/终止」、旧主题 `paper` 不渲染画布；切换主题会取消上一主题的动画帧。
- 假 React 运行时补齐 `canvas` 节点与 `getContext('2d')` 录制桩、`matchMedia`、`requestAnimationFrame/cancelAnimationFrame`，不依赖真实浏览器。

### 文档

- 根 `README.md` 与包 `README.md` 同步：主题数 5→8（列明三套动效皮肤与降级行为）、测试数 69→71（activity 27 / live 5 / dock 23 / control 16）、偏好 `theme` 可选取值；`package.json` 版本升至 0.5.0，描述与关键词同步。

## [0.4.1] - 2026-12-27

### 修复

- **轮末提示条不再滞留旧错误**：在进度条或轮末提示条上点「继续 / 重试并继续」成功后，或会话实况推进到新一轮运行中（进度条经 `/live`、SSE 拿到新快照并广播）时，上一轮的错误提示条立即退场，不再与已恢复运行的进度条互相打架；已恢复但控制能力为 false 时文案改为「会话已恢复运行：等待本轮完成即可」。
- 进度条与轮末提示条共享同一份每会话实况快照（`client.js` 内 liveBus），新增 2 项回归测试（`tests/dock.test.mjs` 现 21 项）。

## [0.4.0] - 2026-12-27

### 新增

- **错误诊断**：新增纯函数诊断层 `shared/diagnosis.js`，保留宿主 `turn/end` 的结构化错误码、HTTP 状态、请求 ID、重试等待与中止原因，映射为「类别 + 原因 + 结论 + 结论徽标（可重试 / 需先处理 / 可继续）+ 建议动作」；`/live` 增加 `diagnosis`，`/turn` 与控制响应同步返回。
- **会话控制**：新增 `control.js`，在进度条操作区提供「暂停」「终止」「继续」按钮；`POST /plugins/dsh-session-progress/control` 经宿主公开服务（`sessionController`、`goals`、`subagents`、`sessionAutoResume`）执行暂停、终止与继续，并带同会话互斥、同动作结果复用、能力判定（`control`）与错误映射（400/403/404/405/409/413）。
- **重启后一键继续**：非活会话或宿主已空闲但事件仍停在 `running` 时按「已中断 / `HOST_RESTARTED`」呈现；点击「继续」由宿主按需恢复会话并投递续做，无需在输入框发命令。用户暂停 / 终止分别呈现为 `stopped` / `terminated`。
- **轮末提示条升级**：展示错误码、原因、结论与「继续 / 重试并继续」按钮；失败提示与按钮旁给出可见错误，6 秒后自动清除。
- **测试**：新增 `tests/control.test.mjs`（16 项），`tests/dock.test.mjs` 增至 19 项，共 67 项；`tests/live.test.mjs` 覆盖 `/control` 路由注册。

### 变更

- `GET /live`、`GET /turn`、`GET /stream` 响应新增 `control` 字段；SSE 指纹纳入控制能力变化。
- `shared/activity.js` 的 `normalizeTurnEnd` 保留错误码与中止原因，新增 `stopped`、`terminated` 状态与 `diagnosis`；进度条根节点增加 `data-state`。
- `package.json` 版本升至 0.4.0，新增导出 `./control.js`、`./shared/diagnosis.js`，`files` 纳入 `control.js`。

## [0.3.0] - 2026-12-26

### 变更

- 包名由本地作用域标识改为可公开发布的 `dsh-session-progress-plugin`，bundle 注册与客户端模块 id 同步更新；HTTP 路由 `/plugins/dsh-session-progress/*` 与浏览器偏好键保持不变。
- 插件显示名统一为「DSH 会话进度插件」；图标无障碍标签、文档标题、包描述与源码注释同步更新。
- 开源整理：补齐根 LICENSE、CONTRIBUTING、CODE_OF_CONDUCT、SECURITY、CHANGELOG、Issue / PR 模板、CI 工作流与 `.gitignore`。
- 文档移除本机绝对路径与内部部署细节，改为通用的安装与开发说明；测试中不再出现旧内部工具名称，替换为中性的未知工具调用用例。
- README 按 GitHub 与插件市场描述习惯重写开篇：突出**非官方社区会话插件**声明，新增「它能帮你做什么」「功能一览」「会话插件附带内容」「它不会做什么（边界与模型体验）」等说明；`package.json` 描述同步标注非官方。
- `package.json` 增加 `engines`（Node.js ≥ 22.15）、`repository`、`homepage`、`bugs`、`author` 元数据，并将 `private` 设为 `false`；仓库地址指向 https://github.com/ammife/dsh-session-progress-plugin 。
- 许可证由 MIT License 变更为 **MITNC-1.0（MIT + NO CLAUDE License）**（source-available，非 OSI 开源许可）：根目录与 npm 包内 `LICENSE` 同步替换，`package.json` 的 `license` 改为 `SEE LICENSE IN LICENSE`，README 徽标、贡献授权口径同步更新。

### 修复

- 修正插件图标 `aria-label` 仍为旧名称的问题。
- 修正文档中 Node.js 版本要求（zstd 解压需要 Node.js ≥ 22.15，而非 ≥ 20）。

## [0.2.0] - 2026-12-26

### 新增

- **SSE 实时推送**：新增 `/plugins/dsh-session-progress/stream`，实时推送本轮 `live` 变化；失败自动回退 `/live` 轮询。
- **本轮遥测**：token 用量与缓存命中率、工具调用与失败率、步骤数、代码改动量、轮次节奏与历史趋势。
- **健康度雷达**：基于真实信号的 0–100 分与提醒条；ETA 置信度。
- **子智能体逐个进度**：增量扫描子会话日志，汇总状态、进度与剩余用时。
- **复制进展摘要**与偏好设置扩展（遥测、健康信号、接管任务清单等开关）。
- **接管原生任务清单（可逆）**：进度条可见且开关开启时隐藏宿主 todo 面板，由插件进展线呈现同一份待办。

### 变更

- 进展线收敛为 `plan`（按本轮待办）与 `adhoc`（无计划两点线）两种，不再把无计划任务硬套工程阶段。
- 视觉系统 v2「工作台仪表」：纵向任务清单、长清单折叠与展开、可收缩为单行摘要、5 套主题。
- 全面独立：移除对旧版任务看板及其交付洞察功能（交接档案、预检、注意力队列）的依赖，只保留真实会话实况能力；服务接口精简为 `live`、`liveWithAgents`、`refreshChildIndex`、`readEvents`、`warm`、`turnSummary`。

### 移除

- 移除旧版任务看板插件及其源码、文档与相关界面；独立化为单一会话进度插件。

## [0.1.0] - 2026-12-26

### 新增

- 对话页输入框上方进度条（`conversation.input.dock`）：按本轮真实事件显示状态、进度、自适应进展线、ETA、复杂度与子智能体。
- 每轮结束提示条（`conversation.chat.turnTail`）。
- Host 服务 `sessionProgress` 与 `/plugins/dsh-session-progress/live`、`/turn` 路由，读取活会话快照与磁盘会话日志（zstd）。
- 主题与显示偏好（`localStorage`）。

[0.3.0]: https://github.com/ammife/dsh-session-progress-plugin/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ammife/dsh-session-progress-plugin/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ammife/dsh-session-progress-plugin/releases/tag/v0.1.0
