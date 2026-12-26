# 跨场景多视角汇总契约（v4）

> 状态：v4 定稿，待用户独立复验（`REVIEW REQUIRED`）。v1 被退回三项、v2 被退回两项、v3 被退回一项，v4 只收这一项，不扩范围。
> 日期：2026-12-05。基线 `milestone/m3 @ 4b6a3b2`（v3 交付提交）。
> 上位文档：第二阶段开发方案 P8（内部规划稿，不在公开快照中）、[场景实例契约](SCENE-INSTANCE-CONTRACT.md)、[问题枝条契约](QUESTION-BRANCH-CONTRACT.md)、[能力证据契约](CAPABILITY-EVIDENCE-CONTRACT.md)。

**v2 相对 v1 的三处收口**（用户 m29700 在隔离真机复验中复现，不是新功能）：

| # | v1 的缺口 | v2 的做法 |
|---|---|---|
| 1 | 冷重启后刷新把已落盘的证据与判断清空，已采纳的判断还被标成失效——重建视角时 Broker 内存里的候选已经不存在，刷新把「重建不出内容」当成了「内容没了」。 | `applySynthesisRefresh` 加**同一次运行优先保留快照**规则：`run_id` 未变且本次重建为空、而旧视角有快照时，保留旧的 `evidence` 与 `judgment`，再按当前来源状态复核。 |
| 2 | 用第 6 版提交，主进程把第 7 版改成第 8 版，采纳从 2 条清成 0 条——`base_revision` 在契约里有、在代码里没接通。 | 刷新、采纳、绑定运行三条写路径都要求 `base_revision` 且必须等于当前 `revision`，否则 `ERR_SYNTHESIS_REVISION_CONFLICT`，原对象一字不动。界面从当前详情取版本号提交。 |
| 3 | 新建一个完全无关的问题，仍自动带入原来两次运行和同一批证据——视角取的是「最近一次已完成运行」，与问题无关。 | 新增 `run_bindings`（按问题存）与 `SceneSynthesisBindRuns`：视角**只认用户为这个问题明确指定的那次运行**；跑过但没指定的场景显示 `run_unbound`，不再自动带入。 |

**v3 相对 v2 的两处收口**（用户 m30212 在隔离真机复验中复现，不是新功能）：

| # | v2 的缺口 | v3 的做法 |
|---|---|---|
| 1 | 省略 `base_revision` 的刷新仍然成功，把修订号从 9 推到 10——v2 只把采纳与绑定做成必带，刷新留成了「给了就核」。 | 刷新与采纳、绑定统一：`base_revision` **必填**且必须等于当前 `revision`；缺版本与版本过期都返回 `ERR_SYNTHESIS_REVISION_CONFLICT`，原对象一字不动。界面刷新从当前详情取版本号提交。 |
| 2 | 移除 B 的运行绑定后再刷新，B 显示 `run_unbound` 却仍带旧 `run_id`、2 条证据、1 条判断，主进程还接受了对旧判断的采纳——快照保留规则只看「`run_id` 是否相同」，没看「这个 `run_id` 是否仍是当前有效绑定」。 | 快照保留以**当前有效绑定**为前提（`runId = boundId !== null && candidate === boundId ? candidate : null`）；新增 `applyBindingToViews`：读取、采纳、列表投影一律先按 `run_bindings` 重投影，绑定被移除或换掉的视角**立即**变成 `run_unbound` 且不带任何内容。盘上快照不删（重绑回同一次运行仍能读回）。 |

**v4 相对 v3 的一处收口**（用户 m30618 在隔离真机复验中复现，不是新功能）：

| # | v3 的缺口 | v4 的做法 |
|---|---|---|
| 1 | 冷重启后换绑到另一次运行再刷新，再绑回原运行刷新，原运行的 2 条证据、1 条判断读回是 0/0、已采纳判断仍失效——v3 的「盘上快照不删」只保住了**当前那份**视角，而换绑刷新把当前视角直接写成了新运行的空内容，旧运行的快照就此被覆盖丢失；绑回时 `sameRun` 恒假，无从恢复。 | 快照按 `{instance_id, run_id}` **归档**（`snapshot_archive`，≤20 条）。刷新时先把落盘里「有内容、且属于另一次运行」的视角按 run_id 存进归档，再允许当前视角被写成空；绑回该运行时若入参给不出内容、归档里有该 `{实例,运行}` 的快照，就从归档恢复 `evidence` / `judgment`。`view_id` 按实例固定，采纳引用仍对得上；擦除闭包同步清洗归档内文本、场景擦除摘除归档条目，被擦内容不能凭归档复活。往返路径放到冷重启之后验收。 |


## 0. 本片做什么、不做什么

**做**：围绕一个问题，选 2–4 个长期场景，把每个场景**最近一次已完成的运行**整理成一张视角卡（证据 / 判断 / 限制），并列展示，允许用户选择性采纳。

**不做**（明确留给后续片，写在这里是为了不让复验期待落空）：

- 不新起场景运行。汇总只读既有运行摘要；要跑场景请到「场景」页按既有预览与确认门启动。这样首片不复制第二套运行编排，也不会绕过 P2-2 的预览依据与 P11 的能力身份核验。
- 不做语义级「谁对谁错」。宪法 #3 不替用户下结论：本片只做机械可判的三类张力（共享依据、状态不一致、同依据不同说法），判断留给用户。
- 不写问题枝条。汇总可选绑定一个既有问题（`question_id`），只做只读回链；把某条视角记成问题的验证依据仍走 P4 的 `RecordQuestionJudgment`。
- 不导出、不跨设备同步、不接 A2A / M7 委托。

## 1. 为什么视角卡要自己存快照

`packages/kernel/src/schema/scene-instance.ts` 的 `SceneRunSummarySchema` 落盘字段是：`run_id` / `run_kind` / `status` / `steps` / `scope_summary` / `receipt_available` / `receipt_id` / `receipt_view` / `error_code` / `note`。其中 `scope_summary` 只有**计数与 ID**（`delivered_knowledge_count`、`invoked_capability_ids`、`selection_commitment`、`source_context`、`model_context`、`external_capability_evidence`），**不含候选判断**；候选（`AgentCandidateEnvelope`：`type` / `title` / `summary` / `statement_kind` / `source_refs`）只在 Broker 运行记录的内存里，冷重启即失。

所以「判断」这一栏有两种做法：扩 `SceneRunSummary` 存候选，或汇总自己快照。选后者，理由三条：

1. 扩 run summary 会改动四张固定键表（`erasure-scene-instances.cjs` 的 `RUN_SUMMARY_KEYS` / `SCOPE_SUMMARY_KEYS` 等）、kernel Schema 与 D3b 冻结专项，而这些是 P2-2 已签认的封板面。
2. 一次汇总在产品语义上就是**一份可回看的记录**：用户点「汇总」那一刻看到什么，之后回看就是什么。自动跟随最新运行会让同一份记录在不同时间显示不同内容，回看失去意义。
3. 快照只存引用与摘要，活体状态每次读取重算——这与 P5 能力证据集、P4 判断依据的做法完全一致（`resolveEvidenceItemState` / `classifyRef`）。

## 2. 汇总记录

独立文件 `growth-data/scene-synthesis.json`，信封 `{schema_version: 1, syntheses: [...]}`，上限 50 份。不进 kernel 十二类正式对象。

| 字段 | 说明 |
|---|---|
| `synthesis_id` | uuid，`deterministicUuid('scene-synthesis:' + question_text + ':' + instance_ids.join(','))` 派生，同一问题同一组场景重复创建返回既有那份 |
| `question_text` | 1–500 字，用户这一轮要问的事 |
| `question_id` | 可空；绑定既有 question 只做只读回链，不写枝条 |
| `instance_ids` | 2–4 个场景实例 ID，按用户选择顺序保存 |
| `run_bindings` | v2 新增，≤4 条：`{instance_id, run_id, bound_at}`。**按问题存**——同一组场景的两个不同问题各有各的绑定，第二个问题不会继承第一个的运行 |
| `views` | 视角卡数组，与 `instance_ids` 一一对应（缺失即 `no_run`） |
| `snapshot_archive` | （v4）≤20 条：`{instance_id, run_id, view, archived_at}`。**按 `{实例,运行}` 归档历史快照**——换绑刷新把当前视角写成空时，旧运行那一份不丢；绑回该运行时据此恢复。旧档无此字段：擦除闭包保真读（原样返回缺失），校验接受旧键集，业务侧按空数组处理，任何写操作自然补全 |
| `adopted_refs` | 用户采纳的条目：`{view_id, kind:'evidence'|'judgment', ref_id}` |
| `adoption_note` | 可空，≤2000 字，用户自己写的采纳理由 |
| `revision` | ≥1，每次刷新视角或改采纳都 +1 |
| `refreshed_at` | 最近一次生成快照的时间 |
| `created_at` / `updated_at` | 时间 |

### 2.1 视角卡

| 字段 | 说明 |
|---|---|
| `view_id` | uuid，`deterministicUuid('synthesis-view:' + synthesis_id + ':' + instance_id)` |
| `instance_id` / `instance_title` | 场景身份与标题（标题是快照，实例改名不回填） |
| `run_id` / `run_status` / `started_at` / `finished_at` | 取自运行摘要 |
| `receipt_available` | 是否有回执可查（`receipt_id` 非空） |
| `evidence` | ≤40 条：`{object_id, object_type, title, state, invalid_reason}`；`state` 为 `live` / `invalid`，读取时重算 |
| `judgment` | ≤20 条：`{candidate_id, statement_kind, title, summary_excerpt, source_object_ids, state, invalid_reason}`；`summary_excerpt` ≤400 字，读取时若来源全部失效则置空 |
| `limitation` | `{delivered_count, blocked_count, filtered_out_count, permission_denied_count, invoked_capability_ids, error_code, note}` |
| `unavailable_reason` | 视角不可用的原因码：`no_run`（该场景一次都没有已完成运行）/ `run_unbound`（v2 新增：跑过，但还没为这个问题指定用哪一次）/ `instance_missing`（实例已删除）/ `instance_closed`（实例已关闭）/ `null` |

**关键边界**：`evidence` 与 `judgment` 只存引用、类型、标题与摘要截断，**不存知识正文、不存复盘原文**。来源失效时 `state='invalid'` 并给出原因，标题保留（用户要能认出「这里原本是哪一条」），摘要清空（正文不再重复暴露）。

### 2.2 运行绑定（v2）

v1 的视角取「该场景最近一次已完成运行」，这在多问题场景下是错的：用户为问题甲跑过 A、B，再为问题乙建汇总时，乙会自动挂上甲的那两次运行和同一批证据，看起来像乙也有了结论。

v2 改成显式绑定：

1. 用户在建好汇总后，为每个场景**明确选一次运行**（界面 `gp-syn-run-select`，只列该场景 `status='completed'` 的运行，文案带开始时间与送达条数）。
2. 提交走 `SceneSynthesisBindRuns`（整批覆盖，按 `instance_id` 唯一），主进程逐条核：运行必须属于该场景（`ERR_SYNTHESIS_RUN_NOT_FOUND`）且已完成（`ERR_SYNTHESIS_RUN_NOT_COMPLETED`）。
3. 刷新时 `buildView` **只认 `boundRunId`**：绑了但那次运行找不到 → `run_unbound`；一次都没跑完 → `no_run`。两者分开，因为下一步动作不同（前者去选运行，后者去跑场景）。
4. 绑定不动采纳集合，也不复制运行内容——`run_bindings` 只是「这个问题的第 N 个视角以哪次运行为据」。

## 3. 三类张力（机械可判，不替用户下结论）

`detectSynthesisTensions(views)` 只做字符串与集合运算：

1. **共享依据** `shared_evidence`：两条及以上视角的 `evidence.object_id` 交集。说明「这几个场景看的是同一份材料」，这正是多视角可比的前提。
2. **状态不一致** `conflicting_status`：同一 `object_id` 在一个视角里 `live`、另一个里 `invalid`。这通常意味着某场景的授权范围更窄或资料已漂移——是要用户自己判断的事，本片只并列。
3. **同依据不同说法** `divergent_judgment`：两条 `judgment` 的 `source_object_ids` 有交集，但 `summary_excerpt` 不相等（去空白后比较）。只并列，不排序、不打分、不说谁更可信。

## 4. 部分完成

汇总必须允许「有的场景还没跑过」：

- 选中的场景无已完成运行 → 该视角 `unavailable_reason='no_run'`，其余视角照常生成。界面显示「这个场景还没有可用的运行，去场景页跑一次再回来汇总」，并提供跳转。
- **（v2）跑过但没指定运行** → `unavailable_reason='run_unbound'`，界面显示「这个场景跑过，但还没指定用哪一次运行」并在该视角内给出运行下拉。与 `no_run` 分开，因为下一步动作不同：前者选一次运行，后者去跑场景。
- 实例已被删除 → `instance_missing`；已关闭 → `instance_closed`（关闭不是删除，历史运行仍可读，但不再产生新视角）。
- 全部视角都不可用 → 汇总仍可保存（用户可能想留着问题文本），但界面明确「当前没有可用视角」，`Refresh` 不报错。

## 5. 选择性采纳

- 只能采纳 `state='live'` 的条目；失效条目不可采纳（按钮禁用 + 稳定码 `ERR_SYNTHESIS_REF_UNAVAILABLE`）。
- **（v2）采纳必须带 `base_revision`**，且必须等于当前 `revision`，否则 `ERR_SYNTHESIS_REVISION_CONFLICT`，原采纳与备注一字不动。理由是采纳是整批覆盖：拿旧版本覆盖新版本会把别人（或自己上一次）刚选的两条静默清成零条。
- 刷新同理带 `base_revision`（**v3 起必填**，缺版本与版本过期都拒）。绑定运行必带。
- 采纳只记录「用户选了这条」，不复制正文、不生成新对象、不写问题枝条。
- 可撤销采纳（再次提交同一批 `adopted_refs` 即为当前状态全量覆盖）。
- `adoption_note` 是用户自己的话，可以空。

## 6. 冷重启与来源失效

- 冷重启后：汇总列表、视角卡、采纳记录、运行绑定全部可读（落盘）。
- **（v2）刷新不摧毁已落盘快照**。冷重启后 Broker 内存里的候选已经不在了，重建视角自然为空；但「重建不出」不等于「原来没有」。`applySynthesisRefresh` 三条规则：
  1. 同一次运行（`run_id` 未变）+ 本次重建为空 + 旧视角有快照 → **保留旧的 `evidence` / `judgment`**，随后按当前来源状态复核（该失效的仍失效）。
  2. 运行绑定不因刷新改变：`run_id` 取「本次传入 ?? 旧值 ?? null」，绑定只由 `SceneSynthesisBindRuns` 改。
  3. 换成另一次运行（`run_id` 变了）时**不沿用旧快照**——那是另一次运行的证据，混进来会让用户以为新运行也看到了这些。
- **（v3）「同一次运行」必须以当前有效绑定为前提**。v2 的规则 1 只看 `run_id` 是否相同，于是解绑之后刷新仍会把旧快照当作「同一次运行」保留下来，界面出现「显示 `run_unbound` 却带着 2 条证据、1 条判断」的矛盾状态，主进程还接受了对那些旧判断的采纳。v3 的判定：
  ```
  boundId   = boundRunId(synthesis, instanceId)          // 当前 run_bindings 里的那条
  candidate = 本次传入 run_id ?? boundId
  runId     = boundId !== null && candidate === boundId ? candidate : null
  sameRun   = 旧视角有 run_id && runId !== null && 旧视角.run_id === runId
  ```
  绑定被移除（`boundId === null`）或换掉（`boundId !== 旧 run_id`）时 `runId` 一律为 `null`，`sameRun` 恒假，快照不被当成「同一次运行」保留。
- **（v3）盘上快照不删，停用由投影负责**。刷新在 `runId === null` 时仍把旧 `evidence` / `judgment` 留在盘上（`run_id` 也保留），只把 `unavailable_reason` 标成 `run_unbound`。理由：把盘上内容清掉会让「解绑后又绑回同一次运行」永久读不回来，而这恰恰是用户会做的事。停用由 `applyBindingToViews` 在**读取、采纳、列表投影**时统一施加：
  - `view.run_id === null` → 原样；
  - `boundId !== null && view.run_id === boundId` → 原样（并把遗留的 `run_unbound` 标记清成 `null`，否则重绑后读回仍是停用态）；
  - 否则 → 返回该视角的空壳（`emptyView` + 原 `view_id`），`unavailable_reason='run_unbound'`，`evidence` / `judgment` 为空数组。
  `resolveAdoptedRefs` 与 `applySynthesisAdoption` 同样走 `effectiveViews`，所以换绑后采纳旧判断得到 `ERR_SYNTHESIS_REF_UNAVAILABLE`「这个场景的运行绑定已经变更，这条记录不再属于当前问题，不能采纳」。
- 活体状态在**读取时**重算：`resolveSynthesisViewState(view, readObject, readInstance)`。实例没了 → `instance_missing`；证据对象被擦除 → 该条 `invalid`（`ERR_SYNTHESIS_EVIDENCE_REMOVED`）；判断的全部 `source_object_ids` 都失效 → `invalid`（`ERR_SYNTHESIS_JUDGMENT_UNSOURCED`）且摘要清空。
- 已采纳但后来失效的条目：保留在 `adopted_refs` 里并在界面标「已失效」，**不自动移除**——自动移除会让用户以为从没选过。
- **（v4）冷重启后换绑往返靠归档恢复**。v3 的「盘上快照不删」只保住当前那份视角，换绑刷新把它直接写成新运行的空内容，旧运行的快照被覆盖丢失；绑回时 `sameRun` 恒假无从恢复。v4 的 `applySynthesisRefresh`：
  1. 归档：每个实例先把落盘里「有内容、且 `run_id` 非空」的视角按 `{instance_id, run_id}` 存进 `snapshot_archive`（≤20，超出丢最旧），再按本次入参写当前视角。
  2. 恢复：当前绑定那次运行若入参给不出内容（`incomingEmpty`，冷重启后 Broker 内存已空）、而归档里正好有该 `{实例,运行}` 的快照 → 用归档的 `evidence` / `judgment` 恢复。`view_id` 按实例固定，采纳引用仍对得上；活体状态读取时重算。
  3. 换绑期间如实空：新运行没有可重建内容、归档里也没有该运行的快照时，当前视角就是空（不偷用旧运行的快照）；绑回原运行才从归档恢复。
  4. 擦除闭包同步：`scrubErasedObjects` 对归档内快照同样清被擦对象的文本；`dropErasedInstances` 摘掉被擦场景的全部归档条目——被擦内容不能凭归档复活。旧档无 `snapshot_archive` 字段时**保真读**（原样返回缺失、不改内存对象、不写回），校验接受旧键集，业务侧 `(s.snapshot_archive || [])` 按空处理；**严禁读时补 default**——擦除 plan 承诺与 apply 后 reverify 基于读到的对象算字节，读时补 default 会让写入字节与承诺不符、收敛卡在 persistent、维护门无法释放（p22 S6 实测稳定复现 `ERR_ERASURE_IN_PROGRESS`）。

## 7. 稳定码

| 码 | 含义 |
|---|---|
| `ERR_SYNTHESIS_NOT_FOUND` | 汇总不存在 |
| `ERR_SYNTHESIS_LIMIT` | 超过 50 份 |
| `ERR_SYNTHESIS_VIEW_COUNT` | 场景数量不在 2–4 |
| `ERR_SYNTHESIS_INSTANCE_DUPLICATE` | 同一场景选了两次 |
| `ERR_SYNTHESIS_INSTANCE_MISSING` | 创建时引用了不存在的实例 |
| `ERR_SYNTHESIS_NO_VIEWS` | 刷新时没有任何可用视角（不写盘，返回现状） |
| `ERR_SYNTHESIS_REVISION_CONFLICT` | `base_revision` 与当前不符，或该写路径必带而没带（v3：刷新/采纳/绑定三条统一） |
| `ERR_SYNTHESIS_REF_UNAVAILABLE` | 采纳了失效条目 |
| `ERR_SYNTHESIS_REF_NOT_IN_VIEW` | 采纳的条目不在该视角里；v2 起也用于「给不在汇总里的场景绑运行」 |
| `ERR_SYNTHESIS_INPUT_INVALID` | 入参结构不合法（v2：同一场景被绑了两次运行等）；与「场景数量不对」分开，免得问题为空被报成场景数错 |
| `ERR_SYNTHESIS_RUN_NOT_FOUND` | （v2）指定的运行在这个场景下不存在 |
| `ERR_SYNTHESIS_RUN_NOT_COMPLETED` | （v2）指定的运行还没完成，不能作为回答这个问题的依据 |
| `ERR_SYNTHESIS_EVIDENCE_REMOVED` | 证据对象已不可用（读取时） |
| `ERR_SYNTHESIS_JUDGMENT_UNSOURCED` | 判断的全部出处都不可用（读取时） |
| `ERR_STORAGE_CORRUPT` | 落盘文件损坏（fail-closed，不静默修复） |

## 8. 反例清单

| 编号 | 反例 | 期望 |
|---|---|---|
| N1 | 只选 1 个场景 | `ERR_SYNTHESIS_VIEW_COUNT`，零写入 |
| N2 | 同一场景选两次 | `ERR_SYNTHESIS_INSTANCE_DUPLICATE` |
| N3 | 引用不存在的实例 | `ERR_SYNTHESIS_INSTANCE_MISSING` |
| N4 | 三个场景，其中一个从没跑过 | 该视角 `no_run`，另两个正常，整体成功 |
| N5 | 采纳失效条目 | `ERR_SYNTHESIS_REF_UNAVAILABLE`，采纳集合不变 |
| N6 | 采纳不属于该视角的条目 | `ERR_SYNTHESIS_REF_NOT_IN_VIEW` |
| N7 | `base_revision` 过期 | `ERR_SYNTHESIS_REVISION_CONFLICT`，不覆盖 |
| N8 | 证据对象被擦除后读取 | 该条 `invalid` + 原因，标题保留，摘要/正文不出现 |
| N9 | 判断的全部出处都被擦除 | 判断 `invalid`，`summary_excerpt` 置空 |
| N10 | 已采纳条目后来失效 | 保留在采纳集合，界面标「已失效」，不自动移除 |
| N11 | 落盘文件被改成非法 JSON | `ERR_STORAGE_CORRUPT`，不静默重建 |
| N12 | 视角卡里出现知识正文 | 静态门拒绝（只允许标题与摘要截断） |
| N13 | 两个场景看同一份材料 | `shared_evidence` 命中，两视角都保留 |
| N14 | 同一对象一个视角 live 一个 invalid | `conflicting_status` 命中，并列不排序 |
| N15 | （v2）冷重启后直接刷新 | 已落盘的证据与判断仍在，`run_id` 未清空，采纳状态不变，没跑过的场景仍 `no_run` |
| N16 | （v2）用过期 `base_revision` 采纳 | `ERR_SYNTHESIS_REVISION_CONFLICT`，最新采纳与备注一字不动 |
| N17 | （v2）采纳不带 `base_revision` | 同码，不做「没带就当最新」的宽容 |
| N18 | （v2）同一组场景建第二个问题后直接刷新 | 两个视角都是 `run_unbound`，`run_bindings` 为空，不继承第一个问题的运行 |
| N19 | （v2）绑定一个不存在或未完成的运行 | `ERR_SYNTHESIS_RUN_NOT_FOUND` / `ERR_SYNTHESIS_RUN_NOT_COMPLETED`，零写入 |
| N20 | （v3）刷新不带 `base_revision` | `ERR_SYNTHESIS_REVISION_CONFLICT`，revision 不变、盘上一字不动 |
| N21 | （v3）用过期 `base_revision` 刷新 | 同码，不覆盖最新内容 |
| N22 | （v3）解绑某场景后直接读 | 该视角 `run_unbound`，`run_id`/`evidence`/`judgment` 全空，其它视角不受影响 |
| N23 | （v3）解绑后刷新 | 读取投影仍 `run_unbound` 且无内容；盘上快照不删（重绑回同一次运行仍可读回） |
| N24 | （v3）换绑到另一次运行后采纳旧判断 | `ERR_SYNTHESIS_REF_UNAVAILABLE`「运行绑定已经变更…」，采纳集合不变 |
| N25 | （v3）换绑后刷新 | 该视角 `run_id` 已是新运行、内容为空（不沿用旧运行的证据），换回原运行时旧快照恢复 |
| N26 | （v4）冷重启后换绑到另一次运行再刷新 | 该视角如实空（Broker 内存已空、新运行无归档快照），不偷用旧运行的证据；旧运行快照按 `{实例,运行}` 进 `snapshot_archive`；采纳判断按当前绑定失效 |
| N27 | （v4）冷重启后绑回原运行再刷新 | 从归档恢复原证据与判断（不是从 Broker 重建），`view_id` 不变、采纳判断重新 live；归档条目仍在（往返不一次性耗尽） |
| N28 | （v4）归档里的条目被擦除 | 归档内该条文本清空、引用保留；场景被擦时其归档条目整体摘除，被擦内容不能凭归档复活 |
| N29 | （v4）旧档无 `snapshot_archive` 字段 | 擦除闭包保真读（原样返回缺失、磁盘字节不变），校验接受旧键集，业务侧按空数组处理；**不读时补 default**（否则擦除承诺与回读字节不符、维护门无法释放） |
| N30 | （v4）归档超过 20 条 | 只保留最近 20 条（按写入顺序丢最旧），不无限增长 |

## 9. 验收命令

```bash
node scripts/verify-p8-scene-synthesis.cjs          # 纯逻辑与静态门
node scripts/verify-p8-scene-synthesis-electron.cjs # 桌面连续链
```

当前规模：契约 **126** 条断言、桌面连续链 **61** 条断言。

桌面连续链覆盖：建汇总（3 个场景，其中 1 个没跑过）→ **为 A、B 各绑一次已完成运行** → 视角并列与部分完成 → **同一组场景建第二个问题，两视角都是 `run_unbound` 且不继承运行** → 采纳两条 → **用旧版本采纳被拒且最新采纳不变** → **解绑 B 后直接读：B 立即 `run_unbound` 且内容全空、采纳旧证据被拒、刷新后仍停用、重绑回同一次运行旧快照恢复** → **刷新不带/带过期 `base_revision` 都被拒** → 冷重启读回 → **重启后刷新仍保住已落盘快照、`run_id` 未清空、采纳不变** → **（v4）冷重启后换绑往返：换到 B 的第二次运行刷新，B 如实空（Broker 内存已空、无归档快照）、采纳判断按绑定失效；绑回第一次运行刷新，B 从归档恢复原 2 条证据 1 条判断、`view_id` 不变、采纳判断重新 live** → 擦除一条证据来源后该条失效而另一条可用、刷新不抹掉失效痕迹 → 采纳集合里已失效那条保留并标失效 → 删除汇总不影响场景。

换绑往返段刻意放在冷重启之后：重启前 Broker 内存里还有第二次运行的候选，若那时先做往返，第二次运行会生成快照并进归档，冷重启后「新运行无可重建内容」的前提就不成立，测的就不是用户报的那条路径。

## 10. 实现落点

| 文件 | 职责 |
|---|---|
| `packages/kernel/src/schema/scene-synthesis.ts` | Schema、状态纯函数、张力检测、Markdown 无关（本片不导出）；v3 的 `applyBindingToViews` / `effectiveViews` 在这里，刷新与采纳都以当前有效绑定为前提；**v4 的 `snapshot_archive` Schema 与 `applySynthesisRefresh` 的归档/恢复在这里** |
| `electron/lib/scene/scene-synthesis.cjs` | 单写者：读写、创建、刷新、绑定、采纳、删除、损坏 fail-closed；`adoptRefs` 只把采纳结果写回，不把校验用的视角回写盘；`refreshSynthesis` 透传归档（无需改，kernel 层兼容） |
| `electron/lib/erasure/erasure-scene-synthesis.cjs` | 擦除闭包：按 `instance_ids` 与 `evidence/judgment` 引用定位；`run_bindings` 随视角一起摘；**v4 的 `ARCHIVE_ENTRY_KEYS` / `MAX_ARCHIVE`、旧档键集兼容（保真读、不补默认）、`dropErasedInstances` 摘归档、`scrubErasedObjects` 清归档文本在这里** |
| `electron/main.cjs` | `SCENE_SYNTHESIS_COMMANDS` **七条**命令（v2 加 `SceneSynthesisBindRuns`）；`buildView` 只认绑定的运行；刷新、绑定、采纳三条写路径都透传 `base_revision` |
| `apps/web/src/pages/SceneSynthesisPage.tsx` | 侧栏第 8 项「汇总」；test-id `gp-syn-*`；v2 加运行选择器 `gp-syn-run-select` 与 `run_unbound` 独立文案；v3 刷新与采纳都从当前详情取 `base_revision` |
| `scripts/kernel-main-entry.ts` | v4 加导出 `SYNTHESIS_ARCHIVE_MAX` / `SynthesisSnapshotArchiveEntrySchema` / 类型，配套 `build-kernel-main.cjs` 重建 `electron/vendor/kernel-main.cjs` |
| `scripts/verify-p8-scene-synthesis.cjs` | 契约专项（126 条，I 段归档往返 + J 段擦除闭包） |
| `scripts/verify-p8-scene-synthesis-electron.cjs` | 真机连续链（61 条，S4d 冷重启后换绑往返） |
