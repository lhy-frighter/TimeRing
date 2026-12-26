# M2C · C2 规则引擎语义审计（接 UI 前）

> 时间：2026-09-01　分支：milestone/m2c　范围：packages/kernel/src/services/rule-engine.ts 及其数据来源、消费方。
> 原则（M2C-PLAN v2 + 用户评审）：规则只做**候选提醒**，不自动改写内核；逾期只能来自用户手设期限；停滞≠没开应用；冷却按 用户×规则×对象；稍后/关闭分级；拒绝不强制理由；删对象同步清冷却；措辞必须带事实依据。

## 0. 现状结论

- rule-engine 是**纯函数、无状态**：每次 `runAllRules(kernel, now)` 现算，不记忆任何处置——这是正确分层，"稍后/关闭"状态应由**独立的持久状态层**包裹，不写进引擎。
- 全仓 `apps/web` **从未 import** rule-engine；kernel 仅暴露 `runAllRules/generateRuleBasedProposals` 包装（kernel.ts:680/685/693）。提醒 UI、提醒状态（gp:reminder-state）**都尚不存在**，C2 的 UI/状态侧是全新建设。
- 五条规则：`overdue-action`、`stale-goal-no-actions`、`stale-goal-no-progress`、`pattern-time-estimation`、`commitment-due-soon`、`stale-question`。

## 1. 对照评审八条的语义核对

| # | 评审要求 | 现状 | 结论 |
|---|---|---|---|
| 1 | 逾期只来自用户手设 due_date，AI 不猜 | 引擎只读 `due_date`，不臆造，方向对 | **但写入链路是断的，见 P0** |
| 2 | 停滞≠几天没开应用 | `detectStaleGoals` 依据关联行动的 `updated_at/completed_at`，不读应用打开时间 | 合格；两处阈值/语义要修，见 P2 |
| 3 | 触发/复位/失效条件清晰 | 引擎无状态、每次重算；**完全没有**处置/复位状态层 | 需新建持久状态层 |
| 4 | 冷却粒度=用户×规则×对象 | 无 | 状态层键 = `ruleId × objectId`（单用户本地）；无对象的 pattern 类用 ruleId |
| 5 | "稍后"时长、"关闭"分本次/该任务/永久 | 无 | 稍后=snoozeUntil（默认 24h）；关闭三级，见 §3 |
| 6 | 拒绝不强制理由 | 无 UI | UI 不弹理由框（实现时遵守） |
| 7 | 删对象同步清冷却 | 无 | 状态层渲染时对"关联对象已查不到"的条目过滤并 GC，幂等，不耦合删除钩子 |
| 8 | 措辞带事实依据（"因为你设了 X 期限…"） | 现 message 全是泛化句，**不含标题/具体期限/事实** | P1：RuleFinding 补事实字段并重写措辞 |

## 2. 问题清单（按严重度）

### P0｜用户手设期限链路本身断裂（逾期规则永远拿不到真实数据）
- 唯一给 action 写 `due_date` 的 UI 是 QuickRecord：`<input type="date">` 产出裸日期 `YYYY-MM-DD`（QuickRecord.tsx:87 直接赋给 due_date）。
- 但 `ActionSchema.due_date = z.string().datetime()`（schema/objects.ts:147）。**实测**（工作区 zod）：
  - `"2026-09-05"` → **Invalid datetime（FAIL）**
  - `"2026-09-05T00:00:00.000Z"` → OK
  - `"2026-09-05T00:00:00+08:00"` → **FAIL（只接受 Z 后缀 UTC）**
- `recordObject` 用 `AnyObjectSchema.parse(...)`（kernel.ts:140，**非 safeParse、抛异常**），QuickRecord:88 外层无 try/catch → **用户一选日期，整条行动保存直接抛错**，期限和行动都进不去。
- 后果：逾期规则在真实使用中几乎不会触发，C2 必须先修这条录入链路。
- 修复方向：录入侧把 date-only 规范化为"当天本地结束时刻 23:59:59 → UTC ISO(Z)"（当天到期不算逾期、次日才算，符合直觉）；并在 schema 边界统一做 date-only→datetime 的归一，避免别处再踩。只接受/产出 Z 后缀。

### P1｜提醒措辞无事实依据，且 RuleFinding 不携带事实
- 现文案："有一个行动已逾期 N 天"、"这个目标已经 N 天没有进展了"——用户看不到是**哪件事、自己设的哪天**。
- 补字段：`objectTitle`、`facts: { dueDate?, daysOverdue?, idleDays?, lastEventAt? }`，由引擎从对象读取填充。
- 改写为事实+候选，不指控：
  - 逾期："你为「{标题}」设的期限是 {M/D}，到今天已过 {N} 天。要不要现在花 10 分钟推进，或把期限改到一个更现实的时间？"
  - 零行动："「{标题}」还没有拆出具体行动。要不要先定一个最小的第一步？"（第 0 天不催，见 P2）
  - 停滞："「{标题}」最近一次动作是 {M/D}，之后 {N} 天没有新进展。"——只陈述，不写"你没坚持/你停滞了"。

### P2｜停滞规则的阈值与语义
- `stale-goal-no-actions`：active goal **只要 0 个行动就立即（第 0 天）、每次运行都**建议拆步，没有宽限期、没有冷却 → 会天天催同一个刚建的目标。改为：建目标后给宽限期（建议 2 天）再出现，且受状态层冷却约束。
- `stale-goal-no-progress` 用 `updated_at`（任何编辑都刷新）判断"进展"，语义偏宽。可接受，但措辞只说"最近一次动作"，不宣称"没有努力"。
- `pattern-time-estimation` 的 `historicallyLate` **永久累计**，多年前完成的晚交付也一直计入、反复触发。改为限定近 30 天窗口，并依赖状态层同簇抑制。

### P3｜死代码 / 性能 / 永不触发的规则
- `detectRepeatedOverdue` 里 `const events = kernel.getHistory(action.id); void events;` 是无用死代码，删除。
- `detectStaleGoals` 在 goal 循环内每次全量 `queryContext(action)`（N+1），提到循环外查一次。
- **`detectCommitmentsDueSoon` 实际永不触发**：它依赖 `commitment.deadline`，但全仓除 schema/测试外**没有任何流程给 commitment 写 deadline**（承诺向导不收集期限）。本期决策：**不把它接入提醒 UI**（函数保留并注释"待承诺向导补可选期限后启用"），不假装能用。
- `daysOverdue===0 且 due<now` 显示"今天到期"：与"已逾期"区分保留（当天到期 vs 过期 N 天）。

## 3. 提醒状态层设计（持久、可擦除、幂等）——不搞临时 localStorage 散键

评审红线："若保留抑制，必须说明持久对象、稳定 ID、迁移和擦除方式，禁止临时塞 localStorage。"

- **载体**：走内核统一持久路径（event ledger / schema 化对象），物理上仍由 BrowserStorageAdapter 落盘——这与所有内核数据同一条存储、迁移、擦除通道（M3 双轨迁移统一覆盖），**不是**另起一个无 Schema、不可迁移的 `gp:reminder-state` 散键。
- **稳定键**：`ruleId + ':' + objectId`（pattern 等无对象者 `ruleId`）。不依赖文件路径/易变标题。
- **四种处置**：
  1. 本次忽略（dismiss-this）：当前渲染周期不再出现，重新进入/刷新后仍会出现（最轻，不持久或仅内存）。
  2. 稍后（snooze）：记 `snoozeUntil`，默认 +24h，到期同键再次出现。
  3. 该任务不再提示（dismiss-object）：此 规则×对象 静默，**直到对象发生实质变化**（新增子行动 / 改期 / 状态变化）自动复位——复位条件在引擎侧用 facts 的 lastEventAt 与 dismiss 时快照比较。
  4. 永久关闭（dismiss-forever）：该 规则×对象 不再出现，可在设置里重置。
- **拒绝不要求理由**；所有处置本身记一条事件（谁/何时/对哪个候选做了什么），可擦除、可审计。
- **删对象 GC**：每次计算时，状态条目的 objectId 在 kernel 已查不到 → 过滤并从状态层移除（幂等，重复执行安全）。
- **与 C1 候选信封衔接**：每条提醒进入 UI 前包成 `CandidateEnvelope`（type=`rule-reminder`，source_refs=对象，fact_vs_inference 区分"期限是你设的=事实 / 要不要拆步=候选"，state=pending/snoozed/accepted/rejected/expired）。`suggestProposal=true` 的两条（拆第一步、时间估算洞察）**仍走 proposeChange 确认门**，绝不自动建对象/改内核。

## 4. C2 落地切片（一片一验收）

- **C2-a 引擎与录入修正（纯内核 + 单测）**
  - 修 P0：due_date date-only→当天末时刻 UTC(Z) 归一（录入侧 + schema 边界），补"选了日期也能正常保存"的测试。
  - 修 P1：RuleFinding 增事实字段、事实型措辞；补断言。
  - 修 P2/P3：零行动 2 天宽限、pattern 近 30 天窗口、删死代码、N+1；commitment-due-soon 本期不接（注释标注）。
  - 验收：三包 tsc=0；新增/更新 rule-engine 单测；全量 vitest 绿。
- **C2-b 提醒状态层（内核持久 + 单测）**：四处置、稳定键、实质变化复位、删对象 GC、包 CandidateEnvelope；幂等/可擦除测试。
- **C2-c 此刻页轻量提醒 UI**：一条一行、事实措辞、`现在处理 / 稍后 / ···(该任务不再提示·永久)`，拒绝无理由、不弹窗不打断；双主题截图 + 真实路径走查（造一条逾期→出现→稍后消失→改期复位→删对象 GC）。

## 5. 本期明确不做（防扩大）
- 不做系统级通知/推送/到点弹窗（钟点提醒属 B4 暂缓）。
- 不做承诺 deadline 录入（commitment-due-soon 因此不启用）。
- 不自动生成/修改任何对象；suggestProposal 一律进确认门。
- 不做提醒偏好的复杂设置页（仅留"重置已关闭提醒"的最小入口）。
