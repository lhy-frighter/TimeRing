# 问题枝条 · 两次验证契约（v3 定稿）

> 状态：**v3 定稿**（P4/P10「一个问题，两次验证」）
> 基线：`milestone/m3 @ 5d4c1e7`（v2 收口提交）
> 定位：复用既有问题枝条与知识工作台，让同一条问题从「原先怎么想」走到「现在怎么看」，每一轮都能打开出处；撤销一条证据后枝条明确标示失效并保留另一条。

---

## v3 相对 v2 的两处收口

v2 已通过用户独立复跑（契约 79/79、真机 36/36），但同一条链上还有两个缺口。v3 只补这两处，v2 已成立的部分（依据选择器、原文摘录、打开记录、顺序、零模型调用）一律不变：

| 缺口 | v2 的实际表现 | v3 的做法 |
| --- | --- | --- |
| 擦除后修订判断忘了曾引用它 | 枝条层正确地把被擦反证留在原位并标失效，但修订判断的依据列表与详情**同时少了一条**——被擦的那条从两处消失，用户看不出「我当初依据过它」 | 判断依据改成**当前值 ∪ 历史值**：`supports` 与 `supports_detail` 都从 insight 自己的事件历史取冻结值（`collectEverSupportIds`）再与当前 `supporting_evidence_ids` 并集。被擦那条以 `state:'invalid'` + `ERR_QUESTION_BRANCH_REF_REMOVED` 留在原位，标题为空（正文不可读） |
| 打开出处不校验归属 | 只要知道记录 ID，用任意问题的上下文都能取回正文——`GetQuestionBranchEntry` 只按 `ref_id` 查表 | 必须带 `question_id`：ref 必须在该问题当前 `answer_ref_ids` 或历史并集内，否则 `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH`，**不返回正文** |

**为什么必须从事件历史取**：`erasure-closure.ts` 把 `insight.supporting_evidence_ids` 声明为 `uuid-array`，擦除会**直接从对象上摘掉成员**且不补写 updated 事件。所以「枝条层不过滤」不够——源字段本身就是空的。这与问题自身的 `answer_ref_ids` 完全同构，两者都用同一套取证方式。

**列表与详情必须给同一份清单**：`supports` 只给 ID，界面分不出哪条还能点；`supports_detail` 与它同序同长度，逐条带 `state` / `invalid_reason` / `role` / `title`。角色与失效判定抽成共享函数 `classifyRef`，列表和详情各写一遍会漂移成「枝条说还有效、点开说打不开」。

---

## 0. 本片做什么、不做什么

**做**（开工卡三项）：

1. 从**知识工作台**打开同一个问题（可显式选中，不是永远取最新一条）；
2. 组织**两份有出处的材料**（原稿 `document` / 已确认知识 `knowledge_unit`），记录**初始判断**；
3. 完成**两次验证行动**，把**实际结果**、**反证**、**修订后的判断**记回原问题；
4. 冷重启后仍打开同一问题，按记录顺序回看「原先怎么想 → 两次验证发生了什么 → 现在怎么看」，每轮都能打开出处；
5. 撤销其中一条证据后，界面明确标示失效，并保留另一条有效证据。

**不做**：

- 不新增对象类型（判断用 `insight`，结果与反证用 `reflection`，材料用既有 `document`/`knowledge_unit`，顺序用既有 `question.answer_ref_ids`）；
- 不产生 `model`（个人认识更新仍走 P13 的独立确认门）；
- 不改 P13 / P11 / P2-2 已冻结的契约；
- 不把问题枝条正文送进模型外发集合（本片零模型调用）。

---

## 1. 为什么复用 `answer_ref_ids`

`question.answer_ref_ids` 是**既有**字段，且**保序**。它同时承担两件事：

- 「哪些东西属于这条枝条」——成员资格；
- 「按什么顺序记录」——用户记回的先后。

另开一个 `material_ref_ids` 会让「材料」与「判断」落在两条无法合并的序列里，回看时只能按时间戳拼，而时间戳可能相同或倒序。因此本片把 `document` / `knowledge_unit` 加进 `QUESTION_ANSWER_REF_TYPES`（由 4 项扩到 6 项），让所有枝条引用共用一个顺序权威。

**顺序只认 `answer_ref_ids` 的位置**，`created_at` 只作展示，绝不用于排序。

---

## 2. 角色由对象自身字段推出（不额外存标记）

| 角色 | 判定 | 说明 |
| --- | --- | --- |
| `material` | `type ∈ {document, knowledge_unit}` | 材料；知识单元必须已确认且有原文出处 |
| `verification` | `type === 'action'` | 验证行动 |
| `result` | `type === 'reflection'` 且（`reflection_kind==='completion-note'` 或 `reflection_source==='brief'`） | 实际结果 |
| `counter` | `type === 'reflection'` 且 `gap_reason` 非空 | 反证；`counter_evidence` 带出差距分类 id |
| `judgment` | `type === 'insight'` | 判断；`revises` 指向被修订的上一版 |
| `note` | 其余 | 其他引用 |

角色**不落盘**：改判定规则不需要数据迁移，也不会出现「标记与对象不一致」。

---

## 3. 失效判定：三种「读不到」要分开报

| 码 | 含义 | 用户下一步 |
| --- | --- | --- |
| `ERR_QUESTION_BRANCH_REF_REMOVED` | 这条引用**曾被记进枝条**，后来被撤销/擦除摘掉了成员 | 你撤销了这条证据（枝条保留原位） |
| `ERR_QUESTION_BRANCH_REF_MISSING` | 引用仍在 `answer_ref_ids` 里，但对象不存在或不再是 active | 这条对象被归档了 |
| `ERR_QUESTION_BRANCH_OWNER_INVALID` | 复盘所属的验证行动已不可用 | 先处理那条行动 |
| `ERR_KNOWLEDGE_UNIT_UNAVAILABLE` | 知识单元已不是 `confirmed` | 重新确认这条知识 |
| `ERR_KNOWLEDGE_SOURCE_MISSING` | 知识单元失去 `source_locations` 或 `source_document_ids` | 这条知识没有出处了，不能作材料 |

**为什么需要 `everRefIds`**：撤销/擦除走 `erasure-closure.ts` 的 `uuid-array` 语义——把被擦对象**按成员从 `answer_ref_ids` 里摘掉**，而且**不给问题补写 `updated` 事件**（`domain-erasure.ts` 第 ① 步直接改克隆对象，第 ⑤ 步只物化一条不带 ID 的审计事件）。摘完之后当前字段看起来完全干净，用户会以为「这里本来就少一行」。

唯一还能证明「曾经记过」的是问题自己的事件历史。`electron/main.cjs` 的 `collectEverQuestionRefIds` 从三个位置取并集：

1. `created` 事件：`{ object: question }`（快照嵌在 `payload.object`）；
2. `updated` 事件：`{ before, after, changed_fields }`；
3. D3a 之后内联事件账本为空，真正的快照在三层关联体 `getEventTriplesByObject().body.payload`。

历史并集**按首次出现顺序**作为顺序基准：仍在当前字段里的照常判活；只在历史里的保留原位并标 `REF_REMOVED`。

> P13 在 `model.supporting_evidence_ids` 上踩过同一类问题（擦除按成员摘除、不补写事件），本片沿用同一取证路径。

---

## 4. 判断：只能依据枝条上已记下的引用

`RecordQuestionJudgmentInputSchema`（strict）：

```ts
{
  question_id: uuid,
  content: string(1..4000),
  supporting_evidence_ids?: uuid[] (≤20),
  previous_judgment_id?: uuid,
}
```

判据（顺序即报码顺序）：

1. 问题存在且 `type === 'question'`，否则 `ERR_NOT_FOUND`；
2. 问题 `status === 'active'`，否则 `ERR_INVALID_STATE`；
3. `supporting_evidence_ids` 与 `previous_judgment_id` 必须**都在 `answer_ref_ids` 里**，否则 `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH`（「判断只能依据这条枝条上已经记下的引用」）。

写入结果：**一个事务两条事件**——`insight`（`insight_status:'candidate'`，有 `previous_judgment_id` 时带 `previous_version_id`）+ `question`（`answer_ref_ids` 追加）。

**不产生 `model`**：判断是「我在这个问题上的当前看法」，不是「关于我自己的稳定认识」。后者必须走 P13 的 `ProposeWeeklyModel` → `DecideWeeklyProposal` → `ConfirmWeeklyProposal` 确认门。

### 4.1 依据可以是材料、结果、反证（v2）

`supporting_evidence_ids` 的候选集是**本枝条上 `state === 'live'` 的 `material` / `result` / `counter`** 三类：

- **不含 `verification`**：验证行动本身是「我做了这件事」，不是「我看到了什么」。把行动当依据，等于用「我试过」代替「结果是什么」。
- **不含 `judgment`**：上一版判断由 `previous_judgment_id`（→ `previous_version_id`）单独表达，不需要也不应该混进证据列表。
- **不含 `note`**：其他类型不参与判断依据。

界面行为：

1. 勾选了条目 → 按勾选落盘；
2. 一条都没勾 → 回退到 v1 行为（用本枝条已挂的活材料）；
3. 勾选的条目在落盘前失效 → 内核按 §4 第 3 条报 `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH`，**不静默丢弃**。

回看时，判断条目下方直接列出「依据：实际结果「…」、反证「…」」（`gp-qb-entry-supports`），点条目名可跳回原位。

---

## 5. 材料：两类出处都要看

`assertQuestionMaterialRefs` 用于把 `document` / `knowledge_unit` 挂进枝条（`LinkQuestionAnswer` 内部对这两类转调）：

| 判据 | 码 |
| --- | --- |
| 对象不存在 / 非 active | `ERR_NOT_FOUND` |
| 知识单元 `knowledge_status !== 'confirmed'` | `ERR_KNOWLEDGE_UNIT_UNAVAILABLE` |
| 知识单元 `source_locations` 或 `source_document_ids` 为空 | `ERR_KNOWLEDGE_SOURCE_MISSING` |

**为什么两处都看**：`source_locations` 是「原文哪一段」，`source_document_ids` 是「哪份原稿」。撤销来源时擦除闭包按 `uuid-array` 语义只摘成员、不补写事件，所以「摘完变空」是这条知识失去出处的唯一证据。

### 5.1 出处要能看见原文（v2）

`buildQuestionBranch` 给每条条目补 `provenance.excerpts: string[]`——从该对象的 `source_locations[].excerpt` 取**前 3 条**，每条截到 200 字符（超出加 `…`）。这是「当时依据的那段话」，不是「这里有一个对象 ID」。

枝条本身仍是索引：正文留在原稿里，摘录只是让人认出是哪一段。

### 5.2 打开这条记录（v2；v3 补归属核验）

只读命令 `GetQuestionBranchEntry`，入参 `{ question_id, ref_id }`（**v3 起 `question_id` 必填**），返回 `QuestionBranchEntryDetail`：

| 字段 | 含义 |
| --- | --- |
| `ref_id` / `type` / `title` | 身份与标题 |
| `body` | 正文（≤4000 字符）：原稿取 `content`、知识取 `content`、行动取 `title`+`status`、复盘取 `content`、判断取 `content` |
| `open_kind` | 六态：`document` / `knowledge` / `action` / `reflection` / `judgment` / `unavailable` |
| `unavailable_reason` | 失效稳定码；**失效不等于不可读**，正文照样返回 |
| `source_excerpts` / `source_document_ids` | 原文摘录（≤5 条）与来源原稿 |
| `owner_action_id` | 复盘所属行动（点开后可跳到该行动） |
| `gap_reason` / `next_resolution` | 反证专用：差距分类枚举 id 与建议下一步 |
| `supports` / `supports_detail` | 判断专用：冻结的依据列表与逐条状态（v3 起含历史占位） |
| `revises` | 判断专用：上一版判断 |

归属核验（v3）：

| 判据 | 码 |
| --- | --- |
| 缺 `ref_id` | `ERR_PAYLOAD`「缺少要打开的引用」 |
| 缺 `question_id` | `ERR_PAYLOAD`「打开出处必须指明它属于哪条问题」 |
| 问题不存在 / 非 `question` | `ERR_NOT_FOUND`「问题不存在」 |
| ref 不在该问题当前 `answer_ref_ids` 与历史并集内 | `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH`「这条记录不在这条问题的枝条上，不能从这里打开」 |

**为什么必须校验归属**：只按记录 ID 查表意味着知道任意一个 UUID 就能读出正文，枝条的「这条记录属于这条问题」这层含义被绕过了。归属判据必须同时看**当前值**与**历史并集**——擦除会把成员从 `answer_ref_ids` 摘掉，只看当前值会让「已失效但确实曾在这条枝条上」的记录反而打不开。

界面里 `gp-qb-entry-open` 点一次打开、再点收起；打开后：

- 有效项显示标题 + 正文 + 摘录 + 元信息；
- 失效项显示标题 + **中文原因**（`INVALID_LABEL`）+ 稳定码放在括号里（只做排查用，不能顶替给人看的说明）；
- 有 `owner_action_id` 时显示「来自行动 <uuid>」，可据此回到该行动的复盘。

**为什么必须走主进程**：正文在主进程的存储里，渲染端只持有投影；让渲染端自己拼正文，等于绕过读取权限与失效判定。

### 5.3 判断依据的历史占位（v3）

`erasure-closure.ts` 把 `insight.supporting_evidence_ids` 声明为 `uuid-array`：擦除**直接从对象上摘掉成员**，且不补写 updated 事件。因此只看当前字段，被擦的那条依据会从修订判断里彻底消失——用户看不出「我当初依据过它」。

v3 的做法与问题自身的 `answer_ref_ids` 完全同构：

| 层 | 来源 | 行为 |
| --- | --- | --- |
| 当前值 | insight 对象上的 `supporting_evidence_ids` | 原样 |
| 历史值 | `collectEverSupportIds(store, insightId)` 从事件历史取冻结值 | 首次出现顺序去重 |
| 合成 | 当前 ∪ 历史 | 保序去重，作为 `supports` |

`supports_detail` 与 `supports` **同序同长度**，逐条给 `{ ref_id, state, invalid_reason, role, title }`：

- 被擦那条 → `state:'invalid'` + `ERR_QUESTION_BRANCH_REF_REMOVED` + `title:''`（正文不可读，不搬回来）；
- 仍有效那条 → `state:'live'` + 正常 `role`/`title`，可打开；
- 枝条上从未出现过的引用（历史里也没有）→ `state:'invalid'` + `REF_REMOVED` + 空标题。

角色与失效判定抽成共享函数 `classifyRef`，列表与详情都调它——各写一遍会漂移成「枝条说还有效、点开说打不开」。

界面：`gp-qb-entry-supports` 按 `supports_detail` 渲染（缺失时回退 `supports`）；失效项 `gp-qb-entry-supports-invalid` 只显示原因、不给正文；有效项 `gp-qb-entry-supports-live`；详情侧 `gp-qb-detail-supports` 给同一份清单（`-invalid` / `-live`）。

---

## 6. 界面

新增 `apps/web/src/components/QuestionBranchWorkbench.tsx`，挂在 `KnowledgeWorkbench`（「知识」页）内。

| test-id | 作用 |
| --- | --- |
| `gp-question-branch-workbench` | 区块根节点 |
| `gp-qb-question` | 问题下拉（**显式选中**，不是取最新） |
| `gp-qb-entry` | 枝条条目；带 `data-role` / `data-state` / `data-ref-id` |
| `gp-qb-entry-invalid` | 失效条目的明确标示（含原因文案） |
| `gp-qb-entry-source` | 可展开的出处块（`<details>`） |
| `gp-qb-material-option` / `gp-qb-link-materials` | 挂材料 |
| `gp-qb-evidence-picker` | 依据选择器（v2）：列出本枝条仍有效的材料 / 实际结果 / 反证 |
| `gp-qb-evidence-option` | 单条依据勾选项；带 `data-evidence-id` / `data-evidence-role` |
| `gp-qb-evidence-summary` | 「已选 N 条依据。」（v2） |
| `gp-qb-judgment-input` / `gp-qb-judgment-revise` / `gp-qb-judgment-save` | 记判断（首版/修订版） |
| `gp-qb-action-create` / `gp-qb-result-save` / `gp-qb-counter-save` | 建验证行动、记结果、记反证 |
| `gp-qb-entry-supports` | 判断条目下方「依据：…」（v2） |
| `gp-qb-entry-excerpts` | 出处块内的原文摘录（v2） |
| `gp-qb-entry-open` | 「打开这条记录」按钮；带 `data-open-ref-id`（v2） |
| `gp-qb-entry-detail` | 打开后的详情块；带 `data-open-kind`（v2） |
| `gp-qb-detail-title` / `gp-qb-detail-body` / `gp-qb-detail-excerpts` / `gp-qb-detail-meta` | 详情内容（v2） |
| `gp-qb-detail-unavailable` | 失效原因（中文说明在前，稳定码在括号里）（v2） |

失效文案（`INVALID_LABEL`）：

- `REF_REMOVED` → 「这条证据已被撤销，枝条上保留原位以便看清原先依据过什么」
- `REF_MISSING` → 「这条引用已不可用（对象被归档或失效）」
- `OWNER_INVALID` → 「它所属的验证行动已不可用」
- `KNOWLEDGE_UNIT_UNAVAILABLE` → 「这条知识已不是已确认状态」
- `KNOWLEDGE_SOURCE_MISSING` → 「这条知识失去了原文出处」

**「此刻」页原有的 `QuestionBranch` 保留**：本片新增的是知识工作台入口，不替换既有入口。

---

## 7. 反例清单

| 编号 | 反例 | 期望 |
| --- | --- | --- |
| N1 | 判断依据不在枝条上（对象存在但没挂进这条枝条） | `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH` |
| N2 | 判断依据根本不存在 | `ERR_NOT_FOUND`（与 N1 分开报码） |
| N3 | 往已归档问题上写判断 | `ERR_INVALID_STATE` |
| N4 | 挂未确认知识作材料 | `ERR_KNOWLEDGE_UNIT_UNAVAILABLE` |
| N5 | 挂失去出处的知识作材料 | `ERR_KNOWLEDGE_SOURCE_MISSING` |
| N6 | 挂复盘/行动当材料 | `ERR_NOT_FOUND`（材料通道只收文档与知识） |
| N7 | 撤销一条证据后枝条条目数变化 | 不变；该条 `state='invalid'` + `REF_REMOVED` |
| N8 | 撤销一条证据后另一条也被判失效 | 不得发生（擦原稿会级联擦派生知识，故反例擦知识单元） |
| N9 | 界面静默隐藏失效条目 | 不得发生；保留原位并标原因 |
| N10 | 回看按 `created_at` 排序 | 不得发生；只认 `answer_ref_ids` 位置 |
| N11 | 判断顺手写 `model` | 不得发生；P13 确认门独立 |
| N12 | 反证用中文短语填 `gap_reason` | `ERR_PAYLOAD`；必须用差距分类枚举 id |
| N13 | 记判断时把验证行动（`verification`）当依据 | 依据选择器不提供；强行传入仍按 §4 第 3 条校验 |
| N14 | 勾选了依据但落盘时该依据已失效 | `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH`，不静默丢弃 |
| N15 | 判断依据被擦除后从 `supports` 里消失 | 不得发生；依据是历史事实，原样保留，失效由该条自身 `state` 表达 |
| N16 | 打开失效记录显示空白或只显示稳定码 | 不得发生；给出中文原因，稳定码只作括号内排查信息 |
| N17 | 渲染端自己拼正文而不走主进程 | 不得发生；正文读取走 `GetQuestionBranchEntry` 只读命令 |
| N18 | 擦除一条依据后修订判断只剩另一条（曾引用的那条消失） | 不得发生；v3 起 `supports` = 当前 ∪ 历史，被擦那条以 `invalid` 留在原位 |
| N19 | 失效依据的标题/正文被搬回来 | 不得发生；失效项 `title:''`，只给中文原因 |
| N20 | 详情里的依据清单比列表少一条 | 不得发生；两处都走 `supports_detail`，同序同长度 |
| N21 | 用问题 B 的上下文打开只挂在问题 A 的记录 | `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH`，不返回正文 |
| N22 | 不带 `question_id` 直接打开记录 | `ERR_PAYLOAD`「打开出处必须指明它属于哪条问题」 |
| N23 | 归属判据只看当前 `answer_ref_ids` | 不得发生；擦除会摘成员，必须并上历史并集，否则曾在本枝条上的失效记录反而打不开 |

---

## 8. 稳定码

| 码 | 触发 |
| --- | --- |
| `ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH` | 判断依据/修订目标/打开目标不在枝条上 |
| `ERR_QUESTION_BRANCH_REF_REMOVED` | 曾被记进枝条、后来被撤销/擦除摘掉成员 |
| `ERR_QUESTION_BRANCH_REF_MISSING` | 仍在枝条里但对象不存在或非 active |
| `ERR_QUESTION_BRANCH_OWNER_INVALID` | 复盘所属行动不可用 |
| `ERR_KNOWLEDGE_UNIT_UNAVAILABLE` | 知识未确认 |
| `ERR_KNOWLEDGE_SOURCE_MISSING` | 知识失去原文出处 |

---

## 9. 验收命令

```bash
# 契约专项（纯函数 + 静态门）
node scripts/verify-p4-question-branch.cjs          # 89 断言

# 真机连续链（Electron + 隔离 profile）
node scripts/verify-p4-question-branch-electron.cjs # 46 断言
```

真机链覆盖：播种 → 两条问题可显式选中 → 两份材料保序 → 初始判断 → 两次验证 + 结果 + 反证 → 修订判断 → 顺序回看（9 条）→ 撤销一条证据（标失效、另一条仍活）→ 冷重启仍同序同态 → 另一问题仍空 → 界面顺序/失效/出处三处一致 → （v2）界面上建第三条验证、记结果与反证 → 依据选择器只列材料/结果/反证 → 勾选结果与反证修订判断 → 判断带 `supports` 与 `revises` → 冷重启读回所选依据 → 打开结果记录读到正文 → 打开反证记录读到所属行动 → 擦除反证后原位标失效、打开给出中文原因 → 另一条仍能打开正文 → **（v3）擦除后修订判断仍保留被擦那条依据（历史占位）→ 逐条状态一条 `invalid` 一条 `live` → 失效项无标题无正文 → 界面同时显示一条失效一条有效 → 失效项只说明原因 → 详情与列表给同一份清单 → 详情不泄漏已擦正文 → 从错误的问题打开同一记录被拒 → 不带问题身份被拒 → 从正确的问题仍能打开**。

**Electron 真机用例不能在同一批里连续跑**：前一个进程残留会让下一个用例 exit=1；批量时每个用例之间必须清理 electron 进程（单独跑都通过）。

---

## 10. 实现落点

| 文件 | 职责 |
| --- | --- |
| `packages/kernel/src/schema/domain-question-branch.ts` | 纯函数：`buildQuestionBranch`（含 `everRefIds`、`everSupportIdsFor`、`excerpts`、`supports`、`supports_detail`）、`classifyRef`（v3，列表与详情共享）、`buildRecordQuestionJudgment`、`assertQuestionMaterialRefs`、`buildQuestionBranchEntryDetail`（v2 起，v3 加 `everSupportIdsFor`） |
| `packages/kernel/src/schema/domain-question.ts` | `QUESTION_ANSWER_REF_TYPES` 扩到 6 项；材料类转调 `assertQuestionMaterialRefs` |
| `packages/kernel/src/storage/errors.ts` | 新增四条枝条稳定码 |
| `electron/main.cjs` | `collectEverQuestionRefIds` / `collectEverSupportIds`（顶层，自带 require）、`RecordQuestionJudgment`、`GetQuestionBranch`、`GetQuestionBranchEntry`（v2 起，v3 加归属核验） |
| `electron/lib/domain-commands.cjs` | 渲染端白名单加三条命令 |
| `apps/web/src/lib/data-command.ts` | `getQuestionBranch` / `recordQuestionJudgment` / `getQuestionBranchEntry(questionId, refId)`（v3 双参）/ 视图类型 |
| `apps/web/src/components/QuestionBranchWorkbench.tsx` | 知识工作台内的枝条区块（v2 加依据选择器与打开记录，v3 加依据双态渲染与详情依据块） |
| `apps/web/src/pages/KnowledgeWorkbench.tsx` | 挂载点 |
| `scripts/kernel-main-entry.ts` | 导出纯函数与类型 |
| `scripts/build-kernel-main.cjs` | 登记新源文件 |
