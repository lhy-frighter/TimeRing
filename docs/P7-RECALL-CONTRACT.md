# P7 · 下一次任务带回上一次经验（契约 v1.4 定稿）

> 状态：P7 复验退回四项 + 同一边界两条漏口 + 解绑边界收口完成，待用户独立复验；签认后落 `P7 PASSED / FROZEN @ <提交>`。
> 基线：`milestone/m3 @ 1095623`。开工卡：`TimeRing-PHASE2-P7-RECALL-START.md`。
> 主题：完成任务 A、记录结果和判断 → 冷重启 → 同主题任务 B 看见一条**可解释、能查出处**的经验 → 用户决定是否采纳。**优先收口草稿隐私。**

> **v1.4 相对 v1.3 的草稿解绑收口**（用户独立复验 `01d5863` 退回，非新增功能）：
> v1.3 的 `upsertDraft` 只要显式传 `source_action_ref: null` 就解绑，不区分「普通保存」与「独立保存」——用户实测同一份来源已擦除的草稿，普通保存传 `null` 即清掉磁盘绑定（原提交键未变）。v1.4 把解绑绑定到**可校验的独立保存动作**：普通保存（沿用原提交键，或缺省/传 null 但不换键）传 `null` 或换另一个合法 UUID 都不能改掉已有绑定，分别 `ERR_PAYLOAD` 拒绝；只有三要件齐备——**显式 `source_action_ref: null` + 换新的 `submission_idempotency_key` + `supersedes_submission_key` 精确指向旧键（无旧键时缺省/null）**——主进程才原子解绑。用户手写内容全程保留，解绑后仍是草稿、行动数不变。字段表不变（仍 11 键 + LEGACY 10 键），仅收紧 `upsertDraft` 的值语义。详见 §6、§7 N21。

> **v1.3 相对 v1.2 的同一边界两条漏口收口**（用户独立复验 `5cc2a75` 退回，非新增功能）：
> 1. **普通保存能清掉来源依赖** → 给已绑定草稿传格式错误的 `source_action_ref`，旧版 `upsertDraft` 用 `?: null` 兜底把它静默清成 null，随后同一提交键创建了行动。v1.3 改为：显式 `null`（仅「独立保存」）才解除，合法 UUID 才写入，**其余任何值（含非法字符串）一律 `ERR_PAYLOAD` 拒绝保存、原绑定保持不变**；没传则沿用草稿身份已有绑定。
> 2. **旧 10 键召回草稿仍能提交失效出处** → 旧档（无 `source_action_ref` 字段）标题安全泛称里保留了来源 ID，升级冷重启后提交旧草稿仍创建行动。v1.3 新增主进程标题来源解析器 `parseDraftSourceFromTitle`（与渲染端同一 UUID 正则），`upsertDraft` 旧档补字段时与 `CreateAction` 提交门禁反查时**都从标题恢复来源依赖**再复核，失效即 `ERR_DRAFT_SOURCE_INVALID`、零写入、保留用户手写。详见 §6、§7 N19–N20。

> **v1.2 相对 v1.1 的一处收口**（用户独立复验 `3d95b1b` 退回，非新增功能）：
> **R4 改标题后来源依赖丢失** → 用户擦除来源并冷重启后改写旧草稿标题，「重试保存」仍创建了行动（4→5）。根因是 v1.1 的门禁从**编辑后标题**解析出处，改写标题即丢依赖。v1.2 把来源依赖固化为草稿身份字段 `source_action_ref`（采纳时一次性写入，改标题不影响），由**主进程 CreateAction 在 enqueue 内按幂等键反查草稿身份**复核，不信任 renderer 传来的引用；失效即 `ERR_DRAFT_SOURCE_INVALID` 零写入；只有用户显式「独立保存」才置 null 解除。旧档 10 键兼容、新档 11 键。详见 §6、§7 N16–N18。

> **v1.1 相对 v1 的三处收口**（用户独立复验 `27f4ad5` 退回，非新增功能）：
> 1. **R4 来源擦除后旧草稿仍能建行动** → 提交入口在调用领域命令**前**复核草稿标题里的来源行动是否仍有效；失效即阻断、保留用户手写，并提供「独立保存（去掉失效出处）」入口（换新提交键 + 新指纹 + supersedes，不沿用失效键）。
> 2. **R2 同名任务串设置 + 同词触发召回** → 组件在 `taskId` 变化时重读该任务设置并清本页态；「任务 ≥1 且目标 ≥1」要求任务词与目标词是**不同**命中词。
> 3. **R1/R5 桌面证据缺口** → 草稿标题可编辑、确认走编辑后标题；回看面板结果与判断分列必须有真实桌面证据（禁止「面板未挂载」假通过）。

---

## 0. 本片不做 / 起点

- 不新增 kernel 正式对象，不扩 `CreateActionInputSchema` / `SourceEvidenceSchema` 等权威对象契约。
- `growth-drafts.json` 字段表**仅新增一个身份字段** `source_action_ref: string|null`（v1.2 收口 R4：来源依赖随草稿身份保留，不随标题改写丢失）。`upsertDraft` 由 10 键增至 11 键、`erasure-drafts.cjs` 的 `DRAFT_KEYS` 11 键 + `LEGACY_DRAFT_KEYS` 10 键旧档兼容；除此之外不引入任何正文型/提示词型持久字段，出处正文仍只在召回卡片按活体引用本地展示。
- 不向模型外发经验正文、不更新个人模型、不触发 Agent、不建正式行动（召回浏览 + 采纳草稿均零行动写入）。
- 不改关联/相邻机会、求职导出、长期场景协作（各自留片）。
- 起点：M4 学习闭环已有 `ExperienceRecall` 组件 + `matchExperienceForTask` 匹配器 + 采纳草稿入口；本片收其隐私与任务级隔离缺陷。

## 1. 隐私铁律（本片核心）

旧版 `deriveSuggestedStep` 取复盘首句（≤40 字）拼进「可选下一步」，`adoptAsDraft` 又以 `suggestedStep.slice(0,200)` 作草稿标题——**旧复盘正文/旧行动标题/匹配词被自动复制进未确认草稿**。合成标记实测（`artifacts/p7-privacy-probe.cjs`，不提交）：`SECRET_MARK_*` 随原句进入草稿 title。

v1 收口：

- `deriveSuggestedStep(_content, _actionTitle, taskTitle, actionId?)` **完全不读复盘正文与旧行动标题**，只产：
  `安排「<当前任务Title>」前，回看一条已验证的旧经验（出处：行动 <actionId>）`
  （无 actionId 时用「（出处见召回卡片）」）。
- 形参保留 `_content`/`_actionTitle` 以兼容调用点，但以 `void` 明确不使用——**任何旧复盘原句/标记词/匹配理由都不得进入 suggestedStep**。
- 采纳草稿 title = `suggestedStep.slice(0,200)`，因此只含当前任务标题 + 稳定行动 ID 引用 + 安全泛称；不含来源正文。
- 复盘正文、旧行动标题、匹配理由仅按**活体引用**在召回卡片本地展示（用户主动「查看出处」才展开原文），不进草稿、不进 localStorage 偏好、不进回执稳定字段。

## 2. 任务级召回设置（档案作用域）

新增 `apps/web/src/lib/recall-settings.ts`（纯 localStorage，不具 hard-delete 资格）：

- 存储键 `gp:p7-recall-settings:<profile>`（默认 profile `local-profile`）；单任务键 `recallScopeKey(taskId, profile) = <profile>:<taskId>`。
- `RecallSetting{mode:'auto'|'off', learningGoal:string}`；`getRecallSetting` / `setRecallSetting`。
- **同名不同 ID 隔离**：两条同名任务用不同稳定 ID → 不同键，开关/目标互不影响。
- **只存偏好**：学习目标 ≤200 字；条目 ≤200，按 key 排序淘汰；不含任何来源正文/标记词/匹配词。
- 旧档兼容：未知 mode 归 `auto`，缺目标归空串，损坏键按空处理。
- 挂载点传稳定 ID：
  - `NowPage` → `taskId={String(cur.id)}`（当前待办行动 ID）。
  - `ScenarioWorkbench` → `taskId={session?.session_id ? 'wb:'+session.session_id : undefined}`（临时工作台会话 ID）。
  - 不传 taskId 时退化为纯本页态（兼容旧挂载）。

## 3. 召回决策（可解释、最多一条）

- `matchExperienceForTask(query, candidates)` 证据门槛维持 M4 口径：任务词命中 ≥2，或「任务 ≥1 且目标 ≥1」；证据不足返回 `null`（保持安静）。
- **v1.1 收口（R2 同词反例）**：「任务 ≥1 且目标 ≥1」要求任务词与目标词是**不同**命中词——`matchedGoal.some((g) => !matchedTask.includes(g))`。任务词与目标词都是「变量」时不算两条独立证据，返回 `null`。
- **v1.1 收口（R2 同名串设置）**：`ExperienceRecall` 用 `useEffect(..., [taskId])` 在任务 ID 变化时重读该任务设置并清本页态（ignored/recalled/manualOpen/showSource），同名不同 ID 任务不再互串学习目标与关闭状态。
- 同词重复只算一条（`matchedTerms` 去重）；`score = matchedGoal*3 + matchedTask*2`；同分取较新 `createdAt`。
- 最多返回一条（单个 `ExperienceMatch`，非数组）。
- 候选来源：只取 `kernel.queryContext({type:'reflection',status:'active'})` 中 `action_ref_id` 指向的**仍 active 的行动**；来源撤销/擦除后自动出候选集。
- 卡片显示「为什么现在出现」（命中依据）+ 安全下一步 + 出处行动 + 主动展开的原文；「参考/忽略」只改本页状态，不改行动数、不写权威。

## 4. 无匹配与用户掌控

- **v1.1 收口（R1 草稿可编辑）**：`ActionDraftBanner` 渲染 `<input data-testid="gp-draft-title-input">` 可编辑标题；「重试保存」用编辑后标题走 `runCreateActionFlow`（先幂等落草稿再建行动，确认前行动数不变）。新建行动使用编辑后的标题，不含旧复盘正文/原句。
- 无匹配或用户关闭自动召回时，`ExperienceRecall` 返回 `<div data-testid="gp-recall-standalone">`，**只保留学习目标输入**（`data-testid="gp-recall-goal"` / `id="gp-experience-goal"`）——不再像旧版那样连同输入框一起消失。
- 召回卡片不渲染（`gp-experience-recall` 不出现），保持既有「无匹配保持安静」语义（旧回归 U13/U21/U22 的 count===0 断言仍成立）。
- 有 taskId 且存在匹配时提供「关闭带回 / 下次打开时带回 / 查看本次召回」按钮，用户主动控制。

## 5. 稳定回看排序

- `apps/web/src/lib/action-backflow.ts` 新增 `orderByAuthority(records)`：按 `created_at` 字典序升序，**同值用 `id` 字典序决胜**。
- `buildActionBackflow` 内归属本行动的 reflection 先经此排序，再取结果/判断：结果与判断**分列**，结果取首条 `completion-note|brief`，判断取最新一条 `full-reflection`。
- 同一批结果/判断以不同顺序送入读模型、时间并列、同名不同 ID → 回看结果一致（顺序无关、选中项/原出处 ID 一致）。

## 6. 稳定码 / 错误面

本片不新增 kernel/领域权威稳定码。隐私失败以 UI 提示呈现：`ERR_DRAFT_SAVE_FAILED`（沿用草稿保存失败文案）。来源失效后旧建议随活体引用消失，无需新码。

**v1.1 收口（R4 提交入口来源复核）**：新增 `apps/web/src/lib/draft-source-guard.ts`（纯函数零 IO）：
- `DRAFT_SOURCE_REF_RE` 解析标题里的「出处：行动 <uuid>」稳定引用（§1 安全泛称写入；v1.2 起用于**采纳时一次性固化**到草稿身份）。
- `isDraftSourceLive(record)` 只认仍可读的行动对象（软擦除/墓碑/非行动一律失效；来源通常 `done`，不能用 `active` 判定）。
- `withoutSourceRef(title)` 把失效引用换成「出处已失效」，保留用户自写内容。
- `ActionDraftBanner` 的 `retry` 在调领域命令**前**判来源活体；失效则 `setBlocked` 阻断并给 `gp-draft-source-error`（role=alert）；「独立保存」按钮 `gp-draft-save-independently` 去掉失效引用后以**新提交键 + 新指纹 + supersedes** 另存草稿（不沿用已失效提交键，不建行动）。

**v1.2 收口（R4 来源依赖随草稿身份）**：
- 草稿新增**唯一身份字段** `source_action_ref: string|null`（UUID 或 null，合法格式由 `DRAFT_SOURCE_UUID_RE` 校验）。采纳时 `ExperienceRecall.adoptAsDraft` 用 `saveActionDraft({ title, sourceActionRef: cand.actionId })` 固化；用户改写标题不影响该字段。
- `upsertDraft` 用 `currentDraftSourceRef(prev)` 统一取当前绑定（字段优先、旧档从标题恢复）。
- **v1.3 收口（非法值拒绝 + 旧档恢复）**：显式传值时只允许合法 UUID（版本 1–5 + 变体 8/9/a/b，`DRAFT_SOURCE_UUID_RE`）或 `null`；其余任何值抛 `ERR_PAYLOAD`「已拒绝保存，原有来源绑定保持不变」，绝不静默清 null（堵住反例 1）。没传时沿用 `currentDraftSourceRef(prev)`，旧档无该字段则回退 `parseDraftSourceFromTitle(prev.title)` 恢复一次来源依赖（堵住反例 2）。标题解析器与主进程提交门禁共用 `DRAFT_TITLE_SOURCE_RE`，与渲染端 `draft-source-guard.ts` 同口径。
- **v1.4 收口（解绑只走独立保存）**：显式 `null` 仅在「独立保存三要件」齐备时解绑——`changedKey`（新 `submission_idempotency_key` ≠ 旧键）+ `supersedesOk`（有旧键时 `supersedes_submission_key === prevKey`，无旧键时该字段缺省/null）+ 显式 null。普通保存（沿用原键）传 `null`、或换绑到另一个合法 UUID（`wanted !== bound`），一律 `ERR_PAYLOAD` 拒绝、原绑定保持不变。用户手写内容全程不受影响。
- `erasure-drafts.cjs` 的 `DRAFT_KEYS` 增至 11 键，新增 `LEGACY_DRAFT_KEYS`（10 键）旧档兼容，`validateDraftItem` 接受两种键集合，`source_action_ref` 必须是 UUID/null/undefined。
- **主进程 `CreateAction` 提交门禁**（`electron/main.cjs`，enqueue 内、commitDomain 前）：按 `cmd.idempotencyKey` 从 `loadDrafts()` 反查 `submission_idempotency_key === cmd.idempotencyKey` 的草稿，取 `source_action_ref`；**v1.3 起旧档该字段缺失时回退 `parseDraftSourceFromTitle(owner.title)` 从标题恢复**；`store.getObject(ref)` 校验 type=action 且 status/标记未失效，失效即返回 `{ ok:false, code:'ERR_DRAFT_SOURCE_INVALID' }` 且**零写入**。**不信任 renderer 传来的引用**（幂等重放时草稿已删→反查不到→跳过，不阻断合法重放）。
- `ActionDraftBanner` 的 `sourceFailure(d)` 改用 `d.sourceActionRef`（而非编辑标题解析），改标题不丢；`saveIndependently` 显式传 `sourceActionRef: null` 解除依赖。新增稳定码 `ERR_DRAFT_SOURCE_INVALID`（提交被拒，UI 提示「来源已不在当前档案，可去掉失效出处独立保存」）。

## 7. 反例矩阵

| 编号 | 反例 | 期望 |
|---|---|---|
| N1 | 复盘正文含合成敏感标记 | 建议/草稿 title 不含标记与原句 |
| N2 | 旧行动标题含专属词 | 建议/草稿 title 不含旧行动标题 |
| N3 | 采纳后草稿落盘 | 草稿 title 只含当前任务 + 稳定 ID 引用 |
| N4 | 同名不同 ID 任务 | 开关/目标互不影响（键按 ID 分桶） |
| N5 | 证据不足（单泛词命中） | 返回 null，保留目标输入，手动可继续 |
| N6 | 同词重复 | matchedTerms 去重，只算一条 |
| N7 | 来源撤销/擦除 | 旧经验不再进候选，建议消失 |
| N8 | 时间并列回看 | 用稳定 ID 决胜，顺序无关 |
| N9 | 无匹配 | `gp-recall-standalone` 保留输入，`gp-experience-recall` 不出现 |
| N10 | 召回浏览/采纳草稿 | 不建正式行动、不外发、不写个人模型（确认前行动数不变） |
| N11（v1.1） | 采纳后擦除来源行动、冷重启，旧草稿点「重试保存」 | 提交入口复核来源失效→阻断、行动数不变、保留手写、给独立保存入口 |
| N12（v1.1） | 独立保存失效草稿 | 去失效出处、换新提交键+指纹+supersedes，草稿仍在但不建行动 |
| N13（v1.1） | 任务词与目标词同为「变量」 | 不算两条独立证据，返回 null（不召回） |
| N14（v1.1） | 同名不同 ID 任务切换 | 学习目标与关闭状态不串，页面态按新 taskId 重读 |
| N15（v1.1） | 草稿标题编辑后确认 | 新建行动用编辑后标题，不含旧复盘原句 |
| N16（v1.2） | 擦除来源→冷重启→改标题（去出处字样）→重试 | 草稿身份 `source_action_ref` 仍在，门禁拒绝、行动数不变、手写保留 |
| N17（v1.2） | 绕过 renderer 直接以草稿提交键调 CreateAction | 主进程按幂等键反查来源失效→`ERR_DRAFT_SOURCE_INVALID`、零写入 |
| N18（v1.2） | 独立保存失效草稿 | 草稿身份 `source_action_ref` 显式置 null，草稿仍在但不建行动 |
| N19（v1.3） | 给已绑定草稿普通保存传入非法 `source_action_ref`（如 `not-a-uuid`） | 保存被拒 `ERR_PAYLOAD`、原绑定保持不变；不得静默清成 null，更不得据此建行动 |
| N20（v1.3） | 旧 10 键召回草稿标题含已擦除来源 ID，升级冷重启后提交 | `upsertDraft`/提交门禁都从标题恢复来源依赖并复核，失效→`ERR_DRAFT_SOURCE_INVALID`、零写入、保留手写 |
| N21（v1.4） | 来源已擦除的已绑定草稿：普通保存传 `null` 或换另一个 UUID，再以原键提交 | 两次普通保存均被拒（`ERR_PAYLOAD`）、磁盘绑定不变、原键仍 `ERR_DRAFT_SOURCE_INVALID`、行动数不变；仅「独立保存」（换键+supersedes+null）可解绑，仍是草稿 |

## 8. 验收命令

- `node scripts/verify-p7-recall.cjs`（纯逻辑，v1.4 = 60 断言：原 55 + H1–H5 解绑三要件静态门）
- `node scripts/verify-p7-recall-electron.cjs`（真机连续证据，v1.4 = 53 断言：原 47 + H1–H6 连续反例：普通保存清空/换绑被拒→绑定不变→原键仍拒→独立保存新键正确、行动数不变）
- 受影响回归：`verify-m3-timering-learning-loop-electron`（52，U20 已按 P7 口径更新）、`verify-w2-action-backflow`、`verify-w4-workbench-session`、`verify-p22-scene-instances(-electron)`、撤销擦除回归、写点门与清单、`npx vitest run`、`tsc -b apps/web`、`tsc -b packages/kernel`、`npm run build`、`git diff --check`。

## 9. 实现落点

| 文件 | 作用 |
|---|---|
| `apps/web/src/lib/experience-recall.ts` | 安全建议生成（不读正文）、匹配器传 actionId、同词门槛（v1.1） |
| `apps/web/src/lib/recall-settings.ts` | 任务级偏好（新增） |
| `apps/web/src/components/ExperienceRecall.tsx` | 任务级作用域、standalone 输入、安全采纳、taskId 重读（v1.1） |
| `apps/web/src/pages/NowPage.tsx` / `ScenarioWorkbench.tsx` | 传稳定 taskId |
| `apps/web/src/lib/action-backflow.ts` | 权威时间 + ID 稳定排序 |
| `apps/web/src/lib/draft-source-guard.ts` | 草稿来源引用解析/活体判定/去引用（v1.1 新增） |
| `apps/web/src/lib/action-drafts.ts` | 草稿 `sourceActionRef` 字段与透传（v1.2） |
| `apps/web/src/components/ActionDraftBanner.tsx` | 可编辑草稿、草稿身份来源复核、独立保存显式解除（v1.1/v1.2） |
| `electron/main.cjs` | `upsertDraft` 11 键+旧档兼容+非法来源字段拒绝+标题恢复（v1.3）+ 解绑只走独立保存三要件（v1.4）；`CreateAction` 提交入口按幂等键反查草稿来源（含旧档标题恢复）、失效零写入（v1.2/v1.3） |
| `electron/lib/erasure/erasure-drafts.cjs` | `DRAFT_KEYS` 11 键 + `LEGACY_DRAFT_KEYS` 10 键旧档（v1.2） |
| `scripts/verify-p7-recall.cjs` / `-electron.cjs` | 定向专项 + 真机证据（新增） |

## 10. 交付节奏

先交工程验收（隔离档案 + 合成输入 + 真实桌面点击），停 `REVIEW REQUIRED` 由用户独立复验 R1–R5；用户签认后才落 `P7 PASSED / FROZEN @ <提交>`。产品自用（两轮真实任务）由用户自选档案，未发生标待自用。
