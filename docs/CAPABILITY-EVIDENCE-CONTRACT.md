# P5 · 能力证据与下一次使用（契约 v3 定稿）

> 状态：首片已交，经两轮复验退回并收口；本版为第三轮收口后的定稿，交付后停 `REVIEW REQUIRED`，由用户独立复验后落 `P5 / P7 PASSED / FROZEN @ <提交>`。
> 基线：`milestone/m3 @ 23ca8dd`（首片 58c2270/833bd31/0fa013e，起点 643bfdc；第二轮 b2cdfae/0bc5ad4/23ca8dd）。开工卡：`TimeRing-PHASE2-P5-P7-EVIDENCE-START.md`（用户 m25231 口述）+ 两轮复验收口卡（用户 m26553、m26828）。
> 主题：**一个长期目标** → 把「能力缺口 → 实践 → 完成证据 → 适用情境」串成一份用户可编辑、可选用、可导出的证据集 → 同一目标的下一次任务按用户设定的时机与频率带回一条经验。

## v3 相对 v2 的两处收口（复验退回，非新增功能）

| # | 缺口（用户 m26828 实测） | 根因 | v3 修法 |
|---|---|---|---|
| 1 | 逐字比较预览原文与落盘文件，**差一行「生成时间」** | 预览渲染一次、写入时又渲染一次，两次 `generated_at` 必然不同——用户看到的内容和拿到手的文件不是同一份 | 预览时把**渲染好的整段文本**存进一张一次性凭据；确认写入时**原样写它**，不再重新渲染。全文只有一处 `buildCapabilityEvidenceMarkdown` 调用 |
| 2 | **省略预览摘要也能写文件**：直接请求导出、不带凭据，主进程仍返回成功并写出 Markdown | 预览摘要是可选参数，等于「先看后写」只是界面自觉，不是主进程约束 | 新增 `electron/lib/evidence/evidence-export-ledger.cjs`：确认导出**必须**提交 `preview_receipt_id`，缺失/伪造/过期/已用/事实不符一律拒写且零文件；核验在弹保存框之前（不白弹），`consume` 在写盘之前（取消不烧凭据） |

两条修法共同的口径：**「看到的就是写出去的」必须是主进程保证的事实，不是界面的自觉。**

## v2 相对 v1 的两处收口（复验退回，非新增功能）

| # | 缺口（用户 m26553 实测） | 根因 | v2 修法 |
|---|---|---|---|
| 1 | 擦除收敛、代次已推进、主进程已判失效，但**留在原页面**的召回卡片仍展示已擦除的复盘摘录；切页/重载后才排除 | `ExperienceRecall.tsx` 拉证据集的 `useEffect` 依赖数组是空的——只在挂载时读一次，不跟权威代次 | 依赖改 `[version]`（`kernel-context` 每 4s 轮询 `generation`，变化即递增 `version`），重读后失效条目自动退出候选池 |
| 2 | 点「导出」直接弹保存框，用户看不到将写入什么 | 导出是一步动作，没有「先看再确认」 | 新增 `PreviewCapabilityEvidenceMarkdown`（零 IO 零对话框）→ 界面展示全文与跳过原因 → 用户确认后才选保存位置；确认时用**内容身份摘要**复核，过期即拒 |

两条修法共同的口径：**界面上的东西必须能当场自证，而不是靠「离开再回来」才对**。

## 0. 本片不做 / 起点

- **不新增 kernel 正式对象**（十二类对象契约不动）。证据集走独立文件 `growth-data/capability-evidence.json`，与 W4 工作台会话、P2-2 场景实例同一范式：**同档同写者同原子写同擦除闭包**。
- 不复制任何正文进证据集：条目只持 `practice_id` + 用户自写的 `capability_gap`/`applicable_context`。实践结论、行动标题、复盘正文一律**按活体引用**在界面展示。
- 不改 `KnowledgePracticeSchema`（K4 已冻结）、不改 `RecordKnowledgePracticeInputSchema`、不改 `CreateActionInputSchema`。
- 不做求职简历生成器（只做「可选用、可导出」的证据集合与本地 Markdown）；不做语义检索（沿用 P7 的本地词面匹配）；不做多路并行检索合并去重（P7 后续片）。
- 起点：K4 实践证据（`knowledge_practice`）、W2 完成与复盘回看、P4 问题枝条、P7 任务级召回（`matchExperienceForTask` + `ExperienceRecall`）全部已在。

## 1. 证据集（独立文件，不进内核对象）

文件 `growth-data/capability-evidence.json`，信封：

```
{ schema_version: 1, sets: CapabilityEvidenceSet[] }   // sets ≤ 50
```

`CapabilityEvidenceSet`（strict，10 键）：

| 键 | 类型 | 说明 |
|---|---|---|
| `set_id` | string | 确定性 `cev-<32hex>`，由 `goal_id` + `created_at` 派生，同一目标重复创建得同一 ID 时拒绝（幂等） |
| `goal_id` | uuid | **一个长期目标**——证据集的唯一归属根 |
| `title` | string 1..200 | 用户可编辑（默认取目标标题） |
| `summary` | string ≤2000 | 用户可编辑的「这套证据整体说明什么」，缺省空串 |
| `items` | Item[] ≤100 | 见下 |
| `created_at` / `updated_at` | iso | |
| `revision` | int ≥1 | 每次写 +1（乐观并发） |
| `change_log` | Entry[] ≤200 | `{seq, at, actor:'user', intent, fields≤32, detail≤500}` |

`CapabilityEvidenceItem`（strict，8 键）：

| 键 | 类型 | 说明 |
|---|---|---|
| `item_id` | uuid | 确定性，由 `set_id` + `practice_id` 派生（同一实践在同一集合内只能有一条） |
| `practice_id` | uuid\|null | 指向 `knowledge_practice`——**唯一的实践证据入口**。来源被擦后置 `null`（摘引用，见 §6） |
| `capability_gap` | string ≤1000 | 用户自写：这条实践补的是哪个能力缺口 |
| `applicable_context` | string ≤2000 | 用户自写：什么情境下这条能力成立 |
| `selected` | boolean | **默认 false**：只有用户显式选中才进导出与召回 |
| `added_at` | iso | |
| `edited_at` | iso\|null | 用户最后一次编辑缺口/情境的时间 |
| `order` | int ≥0 | 用户排序（同值按 `item_id` 字典序决胜） |

**为什么以 `practice_id` 为唯一入口**：K4 已经把「已确认知识 + 已完成行动 + 属于该行动的复盘」三件套锁死在一个对象里（`assertKnowledgePracticeProvenance`）。证据集若允许直接挂 `action_id`，就会绕开这条校验，出现「没验证过的行动也进证据集」。缺口与情境是**用户判断**，所以留在证据集自己的字段里。

## 2. 活体判定与失效（本片核心）

每个条目在**读取时**解析三层活体链，任一环失效即整条失效：

```
item.practice_id → knowledge_practice（须 active）
  ├─ knowledge_unit_id → knowledge_unit（须 active 且 confirmed）
  ├─ action_id        → action（须 active 且 done）
  └─ reflection_id    → reflection（须 active 且 action_ref_id === action_id）
```

失效条目：

- 在界面**留在原位**，只显示「（已失效：<原因>）」，**不显示任何正文**；
- 不进入导出（即使 `selected=true`）；
- 不进入召回候选；
- 不阻止集合本身存在与其余条目使用。

失效原因稳定码（与 K4 校验一一对应，便于用户知道该去修哪一环）：

`practice_id` 为 `null` 时统一报 `ERR_PRACTICE_UNAVAILABLE`（来源已摘除，无环可查）。

| 码 | 触发 | 界面文案 |
|---|---|---|
| `ERR_PRACTICE_UNAVAILABLE` | 实践记录本身已不在（擦除/软删），或引用已被擦除摘空 | 实践记录已不在当前档案 |
| `ERR_PRACTICE_UNIT_UNAVAILABLE` | 知识单元不活或未确认 | 对应的知识已不可用 |
| `ERR_PRACTICE_ACTION_UNAVAILABLE` | 行动不活或未完成 | 对应的行动已不可用 |
| `ERR_PRACTICE_REFLECTION_UNAVAILABLE` | 复盘不活或不属于该行动 | 对应的复盘已不可用 |

**擦除后必须失效**：`knowledge_practice` 本身在 `drafts_and_temp` 之外，属于正式对象；但擦除 `action`/`reflection`/`knowledge_unit` 会连带清 `knowledge_practice`（`erasure-closure.ts` 已声明）。所以擦除后条目解析到的实践记录不存在 → `ERR_PRACTICE_UNAVAILABLE`。本片**不额外**在擦除协调器里写证据集过滤（不需要：活体链已足够），但仍须把 `capability-evidence.json` 纳入 `drafts_and_temp` 闭包（§6），保证整档擦除与 subset 归属不漏。

## 3. 导出（本地 Markdown，只带选中且有效）

导出是**两步 + 一张凭据**：先预览（零 IO），拿到一次性凭据，再凭它确认写入（主进程复核后原样写预览那段文本）。这不是 UI 装饰——开工卡要求用户先看到将写入的内容；一步到位的「点导出就弹保存框」等于让用户在看不见内容的情况下决定写什么。而「凭据」是让「看到的就是写出去的」成为主进程保证的事实（v3 收口）。

### 3.1 预览 `PreviewCapabilityEvidenceMarkdown`

- 入参 `{ set_id }`；**不开对话框、不写任何文件**，只在队列内读集合 + 逐条活体解析 + 渲染 Markdown。
- 返回 `{ ok, text, generated_at, exported_item_ids, skipped_item_ids, skipped_reasons, preview_digest, preview_receipt_id, preview_expires_at }`。
- 选中且有效的条目为 0 → `ERR_EVIDENCE_EXPORT_EMPTY`，同样附 `skipped_item_ids`/`skipped_reasons`/`preview_digest`（让界面能说清「为什么一条都写不了」），**不签发凭据**。
- `preview_digest` 是**内容身份**（见 §3.3），不是文件哈希——此时还没有文件。
- `preview_receipt_id`（`pev-<32hex>`）是**一次性凭据**：主进程同时把这次渲染好的整段文本（含 `generated_at`）存进凭据，确认写入时原样写它。

### 3.2 确认写入 `ExportCapabilityEvidenceMarkdown`

- 入参 `{ set_id, preview_receipt_id }`——**凭据必填**。
- **弹保存框之前**先核凭据（存在 / 未过期 / 未消费 / 属于本窗口与受信会话 / 属于这套集合），任一不符直接返回稳定码，**不弹框、不写文件**：不白让用户选一次路径。
- 通过后 `dialog.showSaveDialog`（队列外，默认 `能力证据.md`，非 `.md` 自动补扩展名）；用户取消 → `{ ok:true, canceled:true }`，**凭据不消费**（取消不该把预览烧掉，否则再点确认会莫名报已过期）。
- 队列内：`requireFileWritable()` + `assertErasureIdleForBusiness()` → 重读集合 → 逐条活体解析 → 只取 `selected===true` 且活体的条目 → 重算内容身份 → **`consume(receipt, 当前事实)`**：
  - 缺失/不存在/过期 → `ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED`
  - 已消费 → `ERR_EVIDENCE_EXPORT_PREVIEW_CONSUMED`
  - 集合/修订/内容身份/条目集合不符 → `ERR_EVIDENCE_EXPORT_PREVIEW_STALE`（附分类文案），**不消费**（用户的预览仍有效，可以改回去再写）
- 通过后 `evidenceExportFs('write', { file, text: 凭据里的文本 })`——单文件原子写（tmp→rename），**不重新渲染**。
- 返回 `{ ok, canceled, file_path, generated_at, exported_item_ids, skipped_item_ids, skipped_reasons, preview_digest, preview_receipt_id }`——跳过项必须**分类回报**（未选中 / 哪一环失效），不能静默。
- 渲染内容（纯函数 `buildCapabilityEvidenceMarkdown`，零 IO，**全文件唯一调用点在预览分支**）：
  1. 标题 + 生成时间 + 目标标题（目标不活则写「（目标已不可用）」并**仍导出**——用户可能想留档）
  2. 集合 `summary`
  3. 每个选中条目：`## <知识单元标题>` / 能力缺口 / 适用情境 / 实践结论（`practice_result`）/ 实践状态 / 完成时间 / 出处（行动标题 + 复盘摘要 ≤120 字）
  4. 末尾固定一行：`本文件由成长合伙人在本机生成，只包含你在证据集中明确选中的条目。`
- **不导出**：未选中条目、失效条目、集合内其他用户的判断、`change_log`、任何 ID 之外的内部字段。

### 3.3 内容身份摘要（`capabilityEvidenceDigest`）

```
sha256( ['gp-capability-evidence-export-v1', set_id, revision,
        goalAvailable ? '1' : '0', goalAvailable ? goalTitle : '',
        items.length] ++ 每条九项纯量
       joined by \u0001 )
```

九项纯量：`item_id` / `unit_title` / `capability_gap` / `applicable_context` / `practice_result` / `practice_status` / `action_completed_at` / `action_title` / `reflection_excerpt`。

- **刻意不含 `generated_at`**：它是「同一份内容」还是「内容变了」的判据，不该被时间戳污染——否则每次确认都判「内容变了」，用户永远确认不了。生成时间那一行的稳定性由**凭据存文本**保证（写的就是预览那段），不是由摘要保证。
- 也**不含** `selected`/`order`：它们变化会改变 `items.length` 与逐条纯量序列，已经被覆盖。
- 摘要的用途是「确认你看到的就是你要写的」，不是安全边界——真正的边界是凭据 + 写入前重读集合 + 逐条活体解析。

### 3.4 预览凭据（`electron/lib/evidence/evidence-export-ledger.cjs`）

- 纯内存、零 IO、10 分钟 TTL、`pev-<32hex>` 一次性 id（闭包单调 `seq` 参与哈希，同一毫秒两次预览也不会撞 id）。
- 事实六项：`window_id` / `session_id` / `set_id` / `set_revision` / `preview_digest` / `exported_item_ids`（集合类事实排序去重后比较）。
- 同一窗口对同一集合重新预览 → 旧凭据作废（一张凭据只对最后看到的那份内容有效）。
- 凭据不落盘、不进导出、不参与擦除闭包——生命周期就是这一次交互。

## 4. 召回（P7 扩展：时机与频率）

现有 `RecallSetting{mode:'auto'|'off', learningGoal}`（`apps/web/src/lib/recall-settings.ts`，localStorage，`gp:p7-recall-settings:<profile>:<taskId>`）。本片扩两键：

```
RecallSetting {
  mode: 'auto' | 'off',          // 保留：总开关
  learningGoal: string,          // 保留
  cadence: 'each_task' | 'daily' | 'weekly',   // 新增，默认 'each_task'
  lastShownAt: string | null,    // 新增，上次真正展示召回卡的时间（ISO）
  ignoredRefs: string[],         // 新增，本任务内忽略过的来源 ID（≤20，按 ID 去重）
}
```

- `cadence` 只影响**是否展示**，不影响匹配：`daily`/`weekly` 时若 `now - lastShownAt < 24h / 7d`，即使匹配也不展示，只保留「手动查看本次召回」入口（用户主动点仍可看，且**不刷新** `lastShownAt`）。
- 真正展示（自动出现）时写 `lastShownAt = now`。
- 「忽略」= 把 `cand.reflectionId`（或证据集条目的 `item_id`）压入 `ignoredRefs`，本任务内不再展示这一条；换任务（`taskId` 变）时按既有 `useEffect([taskId])` 重读该任务自己的设置，**不串**。
- 「调低频率」= `cadence` 降一档（`each_task → daily → weekly`，`weekly` 再点不变），并提示当前档位。
- 「关闭」= `mode:'off'`（沿用既有语义：`gp-recall-standalone` 保留学习目标输入）。
- 旧档兼容：缺 `cadence` 归 `each_task`，缺 `lastShownAt` 归 null，缺/非法 `ignoredRefs` 归 `[]`。

**候选来源扩展（本片新增一半）**：除既有「active 复盘 + 仍 active 的行动」，同目标下 `selected===true` 且活体的**证据集条目**也进候选池，理由是「同一个长期目标的下一次任务」正是开工卡要求的场景。匹配仍走 `matchExperienceForTask` 的同一证据门槛（任务词 ≥2，或任务 ≥1 且目标 ≥1 且非同词），**最多一条**。

- 证据条目的候选把 `applicable_context` 与知识单元标题作为匹配文本；`reflectionId` 位置放 `item_id`（前缀 `cev-item:` 区分），出处展示为「证据集 · <集合标题>」+ 行动/复盘按活体引用展开。
- **隐私铁律不变**：`deriveSuggestedStep` 仍不读任何正文，只产「安排「<当前任务>」前，回看一条已验证的旧经验（出处：…）」。
- **候选池必须跟着权威代次重读（v2 收口）**：拉 `listEvidenceSets()` 的 `useEffect` 依赖 `[version]`，`version` 由 `kernel-context` 每 4s 轮询 `gpData.session().generation` 递增而来。早先依赖数组是空的，于是擦除在主进程收敛、代次推进、条目已判失效之后，只要用户没离开本页，卡片就还在展示已擦除的复盘摘录——这正是复验退回的第 1 项。重读后 `it.state !== 'live'` 的条目自动退出候选池，另一条有效证据照常被带回。

## 5. 界面

新增 `apps/web/src/pages/CapabilityEvidencePage.tsx`（侧栏第 7 项「证据」），三段：

1. **选目标**：`gp-cev-goal-select`（active 目标列表；无目标时提示先去「成长」建一个）。
2. **编辑集合**：`gp-cev-set-title`（可编辑）/`gp-cev-set-summary`（可编辑）/「保存」`gp-cev-save`；条目列表 `gp-cev-item`（`data-item-id`），每条：知识单元标题 + 实践结论 + 缺口输入 `gp-cev-item-gap` + 情境输入 `gp-cev-item-context` + 选中勾选 `gp-cev-item-selected` + 失效标记 `gp-cev-item-invalid`。
3. **导出（两步）**：主按钮 `gp-cev-export`（文案「预览导出」）→ 出现 `gp-cev-export-preview` 容器：`gp-cev-export-preview-summary`（「将写入 N 条，跳过 M 条：<原因>」/「将写入 N 条，没有跳过任何条目」）+ `gp-cev-export-preview-text`（`<pre>` 全文，可滚动）+ 两个动作 `gp-cev-export-confirm`（「确认并选择保存位置」）/`gp-cev-export-cancel`（「取消预览」）；确认后 `gp-cev-export-result` 显示「已写 N 条，跳过 M 条：<原因>（<路径>）」。
   - 预览属于上一份内容：集合切换、集合修订变化、切换目标都 `setPreview(null)`——留着过期文本可点确认，等于给用户一个必然失败的按钮。
   - 导出成功后同样清空预览，避免「已写完还摆着一份可再确认的旧预览」。

新增条目入口：`gp-cev-add-practice`（从该目标下已完成行动的 K4 实践记录里选；已有条目的实践不重复列出）。

召回卡片（`ExperienceRecall.tsx`）新增：`gp-recall-cadence`（三档按钮组）、`gp-recall-cadence-notice`（当前档位）、「调低频率」`gp-recall-slower`；`gp-experience-ignore` 沿用并把 ID 记入 `ignoredRefs`。

## 6. 持久化 / 擦除 / 写点纪律

- **写者**：`electron/lib/evidence/capability-evidence.cjs`（`readAll`/`writeAll`/`readStoreStrict`/`validateEnvelope`/`upsertSet`/`removeSet`，原子写 `writeFileAtomicFsync`，损坏 `ERR_STORAGE_CORRUPT` fail-closed）。
- **擦除闭包**：`electron/lib/erasure/erasure-capability-evidence.cjs`，与 `erasure-workbench-sessions.cjs` 同构：
  - `CAPABILITY_EVIDENCE_FILE='capability-evidence.json'`；`SET_KEYS`/`ITEM_KEYS` 键表；
  - `setReferences(set)` **只返回 `goal_id`**——集合的归属根只有目标。条目里的 `practice_id` 不是集合归属依据（早先把它算进来，导致擦一条实践就把整份证据集删掉，违反「另一条有效证据仍可用」）；**禁止读 title/summary/gap/context 自由文本**；
  - `detachRemovedPractices(dir, removedIds)`：**摘引用**而非删集合——把命中的 `item.practice_id` 置 `null`、写 `edited_at`、追加 `actor:'system'` / `intent:'detach_source'` 的变更记录，集合与用户判断（缺口/情境/选中）原样保留；无命中不写盘（幂等）；
  - `applySubsetFilter`（`deleted+absent` 恰为 planned；plan 在/执行缺且 planned 非空 → `ERR_ERASURE_DRAFTS_DRIFT`）；`applyGlobalFileDelete`。
- **协调器接线**：`erasure-coordinator.cjs` 在 `draftsPlan.scene_instance_plan` 之后加 `capability_evidence_plan`（global → `global_file_delete`；subset → `planned_ids` 只按 `goal_id` 归属删集合，另带 `detach_practice_ids` 列出本次要摘空的实践引用），执行侧与 replay 侧各调 `applySubsetFilter`/`detachRemovedPractices`，回执写 `detached_item_count`。
- **Plan Schema**：`packages/kernel/src/schema/erasure-journal.ts` 的 `ErasureDraftsPlanSchema` 加第三个 `.nullable().optional()` 成员 `capability_evidence_plan`（`ErasureTempClosurePlanMemberSchema.extend({detach_practice_ids})`）；`ErasureReceiptSchema.capability_evidence` 加可选 `detached_item_count`。
- **写点登记**：`persistence-write-classifier.cjs` 的 `PRIMITIVE_WRAPPERS` 加 `{module:'main.cjs', fn:'evidenceExportFs'}`（导出单文件写原语，与 `mdExportFs`/`canvasExportFs` 同范式）→ 由 20 项变 **21 项**，`scripts/verify-m3-d3b-5b-2.cjs` 的数量断言同步。
- **D3b 冻结片白名单**：`scripts/verify-m3-d3b-2-step5.cjs` 的 erasure 目录文件清单加 `erasure-capability-evidence.cjs`（原十八文件 → 十九）。
- **清单**：新增含 fs 写点的 electron 模块后必须 `node scripts/build-erasure-persistence-manifest.cjs` 重生成。

## 7. 稳定码

| 码 | 场景 |
|---|---|
| `ERR_EVIDENCE_SET_NOT_FOUND` | 集合不存在 |
| `ERR_EVIDENCE_GOAL_UNAVAILABLE` | 目标不活或不存在（创建/保存时） |
| `ERR_EVIDENCE_PRACTICE_UNAVAILABLE` | 加条目时实践记录不活 |
| `ERR_EVIDENCE_PRACTICE_DUPLICATE` | 同一实践已在集合内 |
| `ERR_EVIDENCE_SET_LIMIT` | 集合数超 50 |
| `ERR_EVIDENCE_ITEM_LIMIT` | 条目数超 100 |
| `ERR_EVIDENCE_REVISION_CONFLICT` | 保存时 `base_revision` 不符 |
| `ERR_EVIDENCE_EXPORT_EMPTY` | 选中且有效的条目为 0（导出被拒，零文件） |
| `ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED` | 确认导出未带 `preview_receipt_id`，或凭据不存在/已过期（拒写且零文件，连保存框都不弹） |
| `ERR_EVIDENCE_EXPORT_PREVIEW_CONSUMED` | 同一张凭据第二次确认（一次性，拒写且零文件） |
| `ERR_EVIDENCE_EXPORT_PREVIEW_STALE` | 凭据与本次导出的归属或内容身份不符（集合/修订/内容/条目集合在预览之后有变化），拒写且零文件（§3.3） |
| `ERR_EVIDENCE_EXPORT_FAILED` | 写盘失败（含目标已存在） |
| `ERR_PRACTICE_UNAVAILABLE` / `ERR_PRACTICE_UNIT_UNAVAILABLE` / `ERR_PRACTICE_ACTION_UNAVAILABLE` / `ERR_PRACTICE_REFLECTION_UNAVAILABLE` | 读取时的失效原因（§2） |

## 8. 反例矩阵

| 编号 | 反例 | 期望 |
|---|---|---|
| N1 | 证据集直接挂 `action_id` 绕过 K4 三件套 | 不提供该入口；只有 `practice_id` 可挂 |
| N2 | 加一条未完成行动对应的实践 | `ERR_EVIDENCE_PRACTICE_UNAVAILABLE`（K4 已拒登记，这里也查） |
| N3 | 同一实践在同集合内加两次 | `ERR_EVIDENCE_PRACTICE_DUPLICATE` |
| N4 | 默认全选导出 | `selected` 默认 false；未选中不进导出 |
| N5 | 擦除行动后导出 | 该条失效、不导出、不报错中断；其余条目照常导出 |
| N6 | 擦除后冷重启 | 失效状态仍成立（活体链重算，不依赖内存） |
| N7 | 导出 0 条 | `ERR_EVIDENCE_EXPORT_EMPTY`，磁盘零文件 |
| N8 | 两窗口同 `base_revision` 保存 | 后写者 `ERR_EVIDENCE_REVISION_CONFLICT`，前写者结果保留 |
| N9 | 擦除 `goal` | 集合按 `goal_id` 归属被删（subset），运行摘要式连带 |
| N10 | 整档擦除 | `capability-evidence.json` 文件删除（global） |
| N11 | 频率 `weekly` 内连开两次任务 | 第二次不自动展示；手动入口仍可看且不刷新 `lastShownAt` |
| N12 | 忽略一条后换任务 | 新任务不受该 `ignoredRefs` 影响（按 taskId 分桶） |
| N13 | 证据集条目作召回候选但 `selected=false` | 不进候选池 |
| N14 | 召回卡片建议里出现旧复盘正文 | 不可能：`deriveSuggestedStep` 不读正文 |
| N15 | 导出 Markdown 含未选中条目 | 不允许（`exported_item_ids` 与选中且有效集逐字相等） |
| N16 | 导出 Markdown 含失效条目正文 | 不允许（失效条目不进文件，且原因分类回报） |
| N17 | 擦除一条实践记录（行动/复盘/知识任一环） | **只摘该条引用**：`practice_id` 置 null、条目留在原位报失效、集合与其余条目照常可用，另一条有效证据仍能导出与召回 |
| N18 | 擦除某集合的 `goal_id` | 该集合整份删除（`planned_ids` 只按目标归属），其余集合不动 |
| N19 | 同一实践被擦两次（重放/重试） | `detachRemovedPractices` 幂等：第二次 `changed_sets=0`，不重复写盘、不追加重复审计 |
| N20 | 召回卡片打开着，同时擦除它引用的来源 | **不切页不重载**，卡片在 `version` 递增后自行重读，旧正文消失、另一条有效证据仍被带回（v2 收口第 1 项） |
| N21 | 预览后改了选中集合，再用旧预览确认写入 | `ERR_EVIDENCE_EXPORT_PREVIEW_STALE`，零文件；界面在修订变化时已收起预览，但主进程这一层必须自己挡住（绕过界面的调用同样写不出去） |
| N22 | 预览与确认相隔数秒 | 不判过期：内容身份不含 `generated_at`，同一份内容永远得到同一摘要；而写出去的是凭据里那段文本，所以生成时间那一行也与预览逐字一致（v3 收口第 1 项） |
| N23 | 绕过界面直接请求导出、不带任何凭据 | `ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED`，不弹保存框、磁盘零文件（v3 收口第 2 项） |
| N24 | 伪造一个 `pev-` 开头的字符串当凭据 | 同上：不认「长得像」的 id，账本里没有就是没有 |
| N25 | 同一张凭据成功写一次后再用 | `ERR_EVIDENCE_EXPORT_PREVIEW_CONSUMED`，零文件 |
| N26 | 在保存框上点取消，再点一次确认 | 凭据未被烧掉（`consume` 在写盘之前，不在弹框之前），第二次仍可正常写入 |

## 9. 验收命令

- `node scripts/verify-p5-capability-evidence.cjs`（纯逻辑 + 静态门，**99 断言**）
- `node scripts/verify-p5-capability-evidence-electron.cjs`（真机连续链，**55 断言**，覆盖开工卡第③条：整理并确认 → 选择性导出 → 冷重启后在下一任务看到召回 → 关闭后停止 → 擦除来源后导出与召回都排除失效证据，另一条有效仍可用；另含两轮复验退回项的**同页连续验收**：打开召回 → 完成擦除 → 留在原页确认旧正文消失且有效对照仍可用 → 预览导出 → 确认并读取实际 Markdown **逐字**核对与预览一致；以及 v3 三项凭据反例：省略凭据/伪造凭据/一张凭据写两次）
- 受影响回归：`verify-p7-recall`(60)/`-electron`(53)、`verify-m3-timering-learning-loop-electron`(52)、`verify-p22-scene-instances`(149)/`-electron`(93)、`verify-w4-workbench-session`(59)、`verify-w4-session-electron`(98)、`verify-p11-external-skill`(129)/`-electron`(101)、`verify-p12-life-source`(34)/`-electron`(43)、`verify-m3-d3b`(908)、`verify-m3-d3b-5b-2`(76)、`verify-kernel-main`（零 diff）、`npx vitest run`、`tsc -b apps/web`、`tsc -b packages/kernel`、`npm run build`、清单 `--verify`、`git diff --check`。

## 10. 实现落点

| 文件 | 作用 |
|---|---|
| `packages/kernel/src/schema/capability-evidence.ts` | 新增：Schema（Set/Item/Envelope）+ 纯函数（`buildEvidenceSet`/`applyEvidenceItemEdit`/`resolveEvidenceItemState`/`selectEvidenceItems`/`buildCapabilityEvidenceMarkdown`）+ 稳定码 |
| `packages/kernel/src/schema/erasure-journal.ts` | `ErasureDraftsPlanSchema` 加 `capability_evidence_plan`；`ErasureReceiptSchema` 加 `capability_evidence`（含 `detached_item_count`） |
| `electron/lib/evidence/capability-evidence.cjs` | 新增：文件读写（单写者、原子写、fail-closed） |
| `electron/lib/evidence/evidence-export-ledger.cjs` | 新增：导出预览凭据（`pev-`、10 分钟 TTL、一次性、绑定窗口+受信会话+集合+修订+内容身份，**存渲染好的整段文本**） |
| `electron/lib/erasure/erasure-capability-evidence.cjs` | 新增：擦除闭包（`setReferences` 只按 goal_id、`detachRemovedPractices` 摘引用、subset/global） |
| `electron/lib/erasure/erasure-coordinator.cjs` | 接线 `capability_evidence_plan` 的 plan（含 `detach_practice_ids`）与执行 |
| `electron/lib/erasure/persistence-write-classifier.cjs` | `PRIMITIVE_WRAPPERS` +`main.cjs:evidenceExportFs` |
| `electron/main.cjs` | 11 条命令（`CapabilityEvidenceList/Get/Create/Save/AddItem/EditItem/RemoveItem/SetSelection/Delete` + `PreviewCapabilityEvidenceMarkdown` + `ExportCapabilityEvidenceMarkdown`）+ `capabilityEvidenceDigest` 内容身份 + `evidenceExportFs` 原语 + 顶层函数自带 require + 导出凭据核验（弹框前核对、写盘前消费） |
| `electron/lib/domain-commands.cjs` | 渲染端命令白名单 |
| `apps/web/src/lib/capability-evidence.ts` | 新增：命令封装 + 活体链读模型 + 预览/导出签名（凭据 id 必填） |
| `apps/web/src/pages/CapabilityEvidencePage.tsx` | 新增：证据工作台（含两步导出与预览全文） |
| `apps/web/src/components/Sidebar.tsx` | 第 7 项「证据」 |
| `apps/web/src/lib/recall-settings.ts` | `cadence`/`lastShownAt`/`ignoredRefs` + 旧档兼容 |
| `apps/web/src/components/ExperienceRecall.tsx` | 频率三档、调低频率、忽略入 `ignoredRefs`、证据集候选、跟权威代次重读 |
| `apps/web/src/lib/experience-recall.ts` | 证据集条目候选的匹配文本与出处 |
| `scripts/verify-p5-capability-evidence.cjs` / `-electron.cjs` | 定向专项 + 真机证据 |

## 11. 交付节奏

先交工程验收（隔离档案 + 合成输入 + 真实桌面点击），停 `REVIEW REQUIRED` 由用户独立复验。用户签认后才落 `P5 / P7 PASSED / FROZEN @ <提交>`。产品自用（用一项真实长期目标整理证据并导出一次）由用户自选档案，未发生标待自用。
