# 个人记忆与画像契约（P13 · v1.2 定稿）

> 状态：P13 首片已交付并退回两项（证据快照核定 / 场景本地建议），v1.2 为两项收口后的定稿；用户签认后才落 `P13 PASSED / FROZEN @ <提交>`。
> 日期与定位：2026-12-01。基线 `milestone/m3 @ ac2ffa0`（P13 首片 docs 提交）。
> 上位文档：`docs/PHASE-2-PRODUCT-PLAN.md`（P13 顺序位）、`docs/SCENE-INSTANCE-CONTRACT.md`（场景实例与运行摘要）、`docs/LIFE-SOURCE-CONTRACT.md`（来源/证据活体判定口径）。

**v1.1 相对 v1 的一处收口**（实现中发现，非新增功能）：v1 只要求「逐条支持证据仍然活体」。
但擦除闭包对 `model.supporting_evidence_ids` 是按成员移除（`uuid-array` 语义），被擦掉的那条会
从模型对象里消失——逐条活体校验于是**看不见**它，一条已失去依据的认识会继续影响新建议。
v1.1 让场景授权在授权那一刻冻结 `evidence_ids` 快照，plan 阶段与当前证据集合比对，
少一条即按「关键证据失效」停止使用（与 P11「绑定身份 + 启动前重读权威」同一范式）。

**v1.2 相对 v1.1 的两处收口**（用户独立复验退回，非新增功能）：

1. **证据快照由客户端提供，主进程没有核定**。首片 `SceneInstanceCreate` / `SceneInstanceUpdate`
   把调用方提交的 `model_authorizations[].evidence_ids` 原样存盘。真机反例：一条认识实际有 2 条证据，
   创建时传空快照，主进程接受了 0 条；擦除其中一条后，这条认识仍能进入新预览。
   v1.2 改为：写入口一律经 `deriveSceneModelAuthorization` 从权威存储**重算**版本与完整活体证据快照，
   调用方提交的 `version`/`evidence_ids` 只用于「你看到的是不是过期快照」的一致性判断，不作为写入值。
   同时新增 `ever_supporting_evidence_ids`（该 model 事件历史里声明过的支持证据并集），
   使「擦除后重新授权同一旧版本」也**不能**把资格洗回来——这是 §7 N8 之外必须单独成立的一条。
2. **场景没有给出基于这条认识的本地建议**。首片界面只显示维度/版本/范围/证据数/摘要，
   用户看不到「这条认识说了什么、为什么这次适用」。v1.2 新增 `model_suggestion`：
   由 `buildSceneModelSuggestion` 从已通过核验的 `model_context` 中取一条，
   正文来自认识的 `content_excerpt`（≤200 字符），附适用理由与可展开出处。
   该建议**只在宿主本地生成与展示**，不进 `model_context`、不落盘、不进 knowledge-projection、
   不进外发集合与回执。

---

## 0. 起点与不做

**已有链，不重造**：周复盘 → model 候选 → 用户确认 → 版本取代已经完整存在并可复用。

- `packages/kernel/src/schema/domain-weekly.ts`：`buildProposeWeeklyModel:215`（产出 `model` 对象，`version:1`、`previous_version_id:null`、`model_status:'hypothesis'`、`supporting_evidence_ids=[action_id,reflection_id]`，`model_used` 默认 `weekly-model-candidate-v1`）；
  `buildConfirmWeeklyProposal:346`（同 dimension 已有有效 model 则 `version=old+1`、`previous_version_id=old.id`、旧版置 `superseded`，新版仍 `hypothesis`，`edited_content` 可改写正文）；
  `buildWeeklyProposalDecision:276`（拒绝/延期，不晋升）；`assertWeeklyProposalLive:545`（确认前证据活体）。
- `electron/main.cjs` 周复盘命令族 `:1983-2125`（`ProposeWeeklyModel:2009`、`DecideWeeklyProposal:2020`、`ConfirmWeeklyProposal:2031-2109`、`GetWeeklySnapshot:2111-2125`）。
- `ModelSchema`（`packages/kernel/src/schema/objects.ts:333-348`）：`dimension/content/version/previous_version_id/model_status/scope/supporting_evidence_ids/counter_evidence_ids/valid_from/valid_to`。

**本片只补三处缺口**：①成长页展示 model 版本链与出处；②场景级 model 授权（默认关闭、绑具体实例）；③主进程在场景实际使用前重读权威核验 model 版本/授权/适用范围/证据。

**本片不做**：

- 不改周复盘 → 候选 → 确认链本身，不替换 `ConfirmWeeklyProposal` 的版本语义；
- 不新增 kernel 正式对象类型（model 已有），不新增运行外发通道；本片在宿主本地生成并展示建议，沿用既有 Worker 投影与模型发送边界；
- 不做 P4/P10 知识体系、P5/P7 能力证据与召回频率、P11 GitHub 自助、P8/M7 跨场景、P9 桌面交付；
- 不把 model 正文或证据正文写进场景实例/运行摘要（只写 ID、版本、摘要值与原因）。

---

## 1. 三态正交：确认认识 / 场景授权 / 擦除

三件事彼此独立，界面与回执必须分清，不得混为一谈。

| 动作 | 作用对象 | 可逆性 | 效果 |
| --- | --- | --- | --- |
| **我确认这条认识** | `model.model_status`、`version`、版本链 | 通过新版本取代（不原地复活旧版） | 形成当前有效认识；`ConfirmWeeklyProposal` 已实现 |
| **我允许这个场景使用** | `scene_instance.model_authorizations` | 可撤销（显式 remove） | 仅授权该实例使用；默认关闭、不跨实例继承 |
| **擦除** | model 及其证据对象 | 不可复活 | 按现有档案规则收敛；证据消失后 model 失去可核验出处 |

- 确认一条认识**不会**自动授权任何场景；授权一个场景**不会**改变认识的确认状态或版本。
- 撤销场景授权只删该实例的 `model_authorizations` 条目，不动 model 对象本身。
- 擦除唯一支持证据后，model 仍留在档案中，但失去可核验出处；主进程核验时按 `ERR_SCENE_MODEL_EVIDENCE_INVALID` 拒绝其被场景使用（见 §5）。

---

## 2. 数据模型与旧档兼容

### 2.1 场景模型授权（实例文件，逐条引用）

在 `SceneInstanceSchema`（`scene-instance.ts:168-201`）新增：

```
model_authorizations: z.array(SceneModelAuthorizationSchema).max(20).default([])
```

`SceneModelAuthorizationSchema`（strict）：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `model_id` | uuid | 认识的稳定 ID（model 对象 id） |
| `version` | int≥1 | **授权当时**的版本；当前版本漂移即拒 |
| `authorized_at` | ISO | 授权时刻 |
| `evidence_ids` | uuid[]（≤50，默认 `[]`） | **授权当时**的支持证据集合快照（v1.1 增） |

- `evidence_ids` 不是冗余：擦除闭包对 `model.supporting_evidence_ids` 按成员移除（`uuid-array` 语义），
  于是「证据被擦掉了」在模型对象上**不留痕**——只剩一份看起来干净、却已失去依据的认识。
  冻结授权时的证据集合后，plan 阶段一旦发现当前证据集合缺少授权时依赖的任一条，就按
  「关键证据失效」停止使用（与 P11「绑定身份 + 启动前重读权威」同一范式）。
- 旧档缺 `evidence_ids` → 空数组 → 只做逐条活体校验（升级不因缺字段全面停用）。
- `CreateInput` / `UpdateInput` 同形；`UpdateInput` 增 `append_model_authorizations`（max 20）与 `remove_model_ids`（string 1..200，max 20）；合并按 `model_id` 去重、先 remove 再 append。
- 范围变更（model 授权增删）与资料/能力/来源一致：把 `active` 退回 `draft`，必须先重新「进入」完成复核才能启动。
- 关闭实例时清空 model 授权（与资料授权一致）。

### 2.2 运行范围摘要（运行摘要文件）

`SceneRunScopeSummarySchema`（`scene-instance.ts:244-263`）新增：

```
model_context: z.array(SceneModelContextEntrySchema).max(20).default([])
```

`SceneModelContextEntrySchema`（strict，**不含正文**）：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `model_id` | uuid | 认识 ID |
| `version` | int≥1 | 实际使用的版本 |
| `dimension` | string | 认识所属维度 |
| `scope` | string\|null | 适用范围原文（旧档可为 null） |
| `content_digest` | string | 正文摘要（sha256 前缀），证明是哪一版正文，不含正文 |
| `supporting_evidence_ids` | uuid[] | 支持证据 ID（不含证据正文） |
| `counter_evidence_count` | int≥0 | 反证数量（只计数） |
| `reason` | string | 为什么这条认识适用于本次运行（维度/范围匹配说明） |

### 2.3 旧档兼容

- 旧实例无 `model_authorizations` → 视为空集，行为与 P13 前完全一致；不修改旧档版本链。
- 旧运行摘要无 `model_context` → 补默认空数组；键表与 P22 冻结专项同步（见 §9）。
- 旧 model 缺 `scope`/`counter_evidence_ids`/`valid_from` 等字段 → 成长页如实显示「未记录」，不猜测、不回填；保留 `previous_version_id` 链。

---

## 3. 成长页：版本链与出处展示

`apps/web/src/pages/GrowthPage.tsx`（`:179-233`「关于自己的暂时认识」与 `:245-330`「待确认的认识」）扩展 model 展示水面：

1. **候选**：周复盘产出的 model 候选按现有 `WeeklyLoopPanel` / 确认门呈现（本片不改候选生成与确认命令）。
2. **当前认识**：对 `GetWeeklySnapshot().models` 中 `model_status !== 'superseded'` 的记录，按 dimension 分组展示：
   - `content` 正文；
   - `scope`（适用范围）或「未记录」；
   - `version` 与 `model_status`；
   - 支持证据（`supporting_evidence_ids`）与反证（`counter_evidence_ids`）数量，按现有规则打开出处（活体校验，失效来源标注「已失效」）；
   - `valid_from`/`valid_to` 或「未记录」。
3. **历史**：沿 `previous_version_id` 回溯已被 `superseded` 的旧版本，展示版本号、当时正文与被取代时刻（`updated_at`），只读。
4. **可修订**：用户编辑确认走既有 `ConfirmWeeklyProposal` 的 `edited_content`（恰好推进一版）；拒绝走 `DecideWeeklyProposal`（`rejected`），正式 model 版本不变。
5. **不变式**：成长页只读展示与既有确认命令；不得绕过 `ConfirmWeeklyProposal` 直接改 model 对象。

---

## 4. 场景模型授权

在 `apps/web/src/pages/SceneInstancesPage.tsx` 场景创建/编辑面板加入「个人认识授权」勾选区（与资料/能力/来源授权并列）：

- 数据源：`GetWeeklySnapshot().models` 中 `model_status !== 'superseded'` 的当前版本。
- 每条展示 dimension、content 摘要、version、scope、证据数；勾选即写入 `append_model_authorizations[{model_id,version,authorized_at}]`。
- **v1.2**：勾选时提交的 `version`/`evidence_ids` 只是调用方视图，写入值一律由主进程从权威存储重算（见 §5.1）；界面显示的「证据 N 条」来自权威集合，不是本地推算。
- 默认全不选；编辑面板可 `remove_model_ids`。
- test-id：`gp-scene-instance-models`（勾选区）、`gp-scene-instance-model`（单条，带 `data-model-id`）、`gp-scene-instance-model-bindings`（详情）、`gp-scene-instance-edit-model`（编辑移除勾选）。
- 授权是**实例级**：实例 B 不会因实例 A 授权而获得任何 model 授权。

### 4.1 写入口核定（v1.2）

`SceneInstanceCreate.model_authorizations` 与 `SceneInstanceUpdate.append_model_authorizations`
都经主进程 `deriveSceneModelAuthorizations(claimedList)`：

- `store = getDataStorage()`，`lookup = buildSceneModelLookup(store)`；
- 逐条调 `bundle.deriveSceneModelAuthorization({model_id, version})`；
- 写入 `{model_id, version: 权威版本, authorized_at: 现在, evidence_ids: 权威活体快照排序}`；
- 调用方给的 `evidence_ids` **完全丢弃**（真机 B1b 用伪造 ID 验证被覆盖）；
- 同 `model_id` 去重；`model_id` 缺失 → `ERR_PAYLOAD`。

**为什么必须在写入口核定而不是只在 plan 核定**：plan 只能拦住「已失效」，拦不住「一开始就存了空/残缺快照」。
快照存空后，plan 的「冻结集合 ⊆ 当前集合」恒成立（空集是任何集合的子集），这条认识就永久绕过证据核验。

### 4.2 场景本地建议（v1.2）

`buildSceneModelSuggestion(modelContext, lookup)` 从**已通过核验**的 `model_context` 里取一条：

- 排序：支持证据数降序 → 版本降序 → `model_id` 字典序，取第一条有 `content_excerpt` 的；
- 产出 `SceneModelSuggestionSchema`（strict）：`model_id`/`version`/`dimension`/`scope`/`suggestion`（≤400，正文来自 `content_excerpt`）/`applicability_reason`（≤500）/`content_digest`/`supporting_evidence_ids`；
- `applicability_reason` 明写「范围是什么、与本次条件为何相符、由几条有效证据支持（vN）」；
- 预览返回 `scene_scope.model_suggestion`；界面 `gp-scene-instance-model-suggestion`（含 `-text`/`-why`/`-source`）；
- **三条硬边界**：①只处理已通过 `buildSceneModelContext` 的条目（未授权/失效的进不来）；②正文来自认识本身，不是模板拼装；③不进 `model_context`、不落盘、不进 knowledge-projection、不进外发集合与回执。

---

## 5. 主进程使用前核验（plan 阶段，纯判定）

新增 `packages/kernel/src/services/scene-model-context.ts`（纯函数、零 IO 写）：

- `SceneModelAuthorizationSchema` / `SceneModelContextEntrySchema`；
- `SCENE_MODEL_ERROR_CODES`：`ERR_SCENE_MODEL_UNAVAILABLE`、`ERR_SCENE_MODEL_SUPERSEDED`、`ERR_SCENE_MODEL_VERSION_DRIFT`、`ERR_SCENE_MODEL_EVIDENCE_INVALID`、`ERR_SCENE_MODEL_SCOPE_MISMATCH`、`ERR_SCENE_MODEL_NOT_AUTHORIZED`；
- `SceneModelLookup{ getModel(modelId), isEvidenceLive(objectId), matchesScope(scope, context) }`；
- `assertSceneModelAuthorization(binding, lookup)` 顺序：**存在 → 未撤销 → 未取代 → 版本一致 → 关键证据有效 → 适用范围匹配**；
- `buildSceneModelContext(bindings, lookup, applicability)`：逐条断言后产按 `model_id` 排序的摘要，**不含正文**；scope 不匹配视为「条件不适用」而**跳过该条**（不拒绝运行），其余失败抛稳定码。

`electron/lib/scene/scene-run-scope.cjs` 的 `planRunScope` 增加第 7 步（在来源核验之后、externalPlan 之前）：

- 从 `instance.model_authorizations` 取绑定；
- 组装 lookup：`getModel` 从 `store.getObject` 现读、`isEvidenceLive` 复用与 `assertWeeklyProposalLive` 同源的活体口径、`matchesScope` 用需求文本/场景目标与 scope 的词面匹配；
- 调用 `bundle.buildSceneModelContext(...)`，产出 `sceneModelContext` 纳入返回值；
- 预览与启动共用同一 plan，`sceneModelContext` 与预览依据/`scope_summary.model_context` 逐字一致。

**硬拒绝 vs 跳过**：

| 情形 | 处理 |
| --- | --- |
| model 不存在 / 类型不符 | `ERR_SCENE_MODEL_UNAVAILABLE`（硬拒） |
| `model_status==='superseded'`（旧版被取代） | `ERR_SCENE_MODEL_SUPERSEDED`（硬拒） |
| 当前 `version !== binding.version` | `ERR_SCENE_MODEL_VERSION_DRIFT`（硬拒） |
| 关键证据（`supporting_evidence_ids`）任一失效 | `ERR_SCENE_MODEL_EVIDENCE_INVALID`（硬拒） |
| 授权时冻结的 `evidence_ids` 有一条已不在当前认识里（擦除按成员移除） | `ERR_SCENE_MODEL_EVIDENCE_INVALID`（硬拒，v1.1） |
| `ever_supporting_evidence_ids`（事件历史并集）任一失效 | `ERR_SCENE_MODEL_EVIDENCE_INVALID`（硬拒，v1.2；写入口与 plan 都判） |
| 实例未授权该 model（跨场景继承） | `ERR_SCENE_MODEL_NOT_AUTHORIZED`（硬拒） |
| `scope` 与本次运行条件不匹配 | 跳过该条（不纳入 context、不拒绝运行） |

「实际使用」= 该条 model 进入 `model_context` 并参与本地建议组装；`content_digest` 与 `supporting_evidence_ids` 使回执可核对是哪一版、凭什么。

---

## 6. 稳定码

| 码 | 触发 |
| --- | --- |
| `ERR_SCENE_MODEL_UNAVAILABLE` | model 对象读不到 / 类型不符 / 核验契约不可用 |
| `ERR_SCENE_MODEL_SUPERSEDED` | 授权指向的 model 已被新版本取代 |
| `ERR_SCENE_MODEL_VERSION_DRIFT` | 当前版本与授权版本不一致 |
| `ERR_SCENE_MODEL_EVIDENCE_INVALID` | 关键支持证据失效（擦除/撤销/不存在） |
| `ERR_SCENE_MODEL_NOT_AUTHORIZED` | 请求使用了实例未授权的 model |
| `ERR_SCENE_MODEL_SCOPE_MISMATCH` | 适用范围与本次运行条件不符（保留码，按 §5 走跳过而非硬拒） |

稳定文案不含 model 正文与证据正文。

---

## 7. 反例

- **N1** 拒绝 model 候选后，`GetWeeklySnapshot().models` 中当前有效版本数不变。
- **N2** 编辑并确认后恰好推进一版，旧版 `superseded`、`previous_version_id` 指向旧版。
- **N3** 冷重启读回新正文、旧版本与证据出处；旧档缺字段如实显示「未记录」。
- **N4** 实例 A 授权 model 后适用运行确实带入 `model_context`；实例 B 不继承。
- **N5** 条件不适用的运行不纳入该 model，且不误报错误。
- **N6** 撤销场景授权后，旧预览/旧依据再启动被 `ERR_SCENE_MODEL_NOT_AUTHORIZED` 拒。
- **N7** 旧版被新版本取代后，旧 version 的授权被 `ERR_SCENE_MODEL_VERSION_DRIFT` / `ERR_SCENE_MODEL_SUPERSEDED` 拒。
- **N8** 擦除唯一支持证据后，使用该 model 被 `ERR_SCENE_MODEL_EVIDENCE_INVALID` 拒；冷重启仍成立。
- **N8b**（v1.1）擦除后模型对象上的 `supporting_evidence_ids` 会被按成员移除，逐条活体校验看不见它；
  必须靠授权时冻结的 `evidence_ids` 与当前集合比对才能拒——契约专项 B14 覆盖此反例。
- **N9** 无关对照 model 与对照场景照常可用。
- **N10** 预览与启动的 `model_context` 逐字一致；回执可核对版本/摘要/证据 ID。
- **N11** 成长页/场景授权均不绕过 `ConfirmWeeklyProposal` 直接改 model 状态或版本。
- **N12** 场景授权默认关闭，新建实例 `model_authorizations=[]`。
- **N13**（v1.2）创建/更新场景时提交空 `evidence_ids` 或伪造 ID，写入值仍是权威完整活体快照；
  真机 B1 / B1b 覆盖。
- **N14**（v1.2）擦除一条关键证据后，用同一旧版本重新授权被 `ERR_SCENE_MODEL_EVIDENCE_INVALID` 拒，
  且被拒的请求不改动实例（授权集合与相位不变）；真机 C7b / C7c 覆盖。
  > 该反例必须靠 `ever_supporting_evidence_ids` 才能成立：擦除按成员摘除后当前集合里已看不见那条证据，
  > 只看当前集合的实现在这里会放行（本轮真机就是这样红了两次）。
  > 并集必须从**三层关联体**（`getEventTriplesByObject().body.payload`）取，不能只读内联 `getEventsByObject`——
  > D3a 之后内联账本为空，只读内联等于没有历史。
- **N15**（v1.2）授权且适用的场景里，用户看到一条由该认识正文推导的具体建议（不是元数据模板）；
  未授权场景与条件不适用场景都看不到建议（不是空壳占位）；真机 B9–B12 覆盖。

---

## 8. 验收命令

- `node scripts/verify-p13-personal-model.cjs`（定向 **55 断言**：版本链语义、旧档兼容、授权门禁、摘要不含正文、v1.2 写入口核定 E1–E7、场景本地建议 E8–E14、静态门 D1–D15）
- `node scripts/verify-p13-personal-model-electron.cjs`（真机 38 断言：确认与历史 / 实际使用与建议 / 撤销与擦除；含写入口核定 B1/B1b、建议 B3a–B3d/B9–B12、擦除后重新授权 C7b/C7c）
- 回归：`verify-m3-m4-weekly-loop-electron.cjs`、`verify-m4e/m5b/m5c/m5d-scene-electron.cjs`、`verify-w2-backflow-electron.cjs`、`verify-m3-timering-alignment-electron.cjs`、`verify-m3-timering-learning-loop-electron.cjs`、`verify-p22-scene-instances(-electron).cjs`、`verify-p7-recall(-electron).cjs`、`verify-p11-external-skill(-electron).cjs`。
- 工程：`node scripts/build-kernel-main.cjs`（零 diff）、`node scripts/build-erasure-persistence-manifest.cjs`、`npx.cmd vitest run`、`npx.cmd tsc -b apps/web`、`npx.cmd tsc -b packages/kernel`、`npm.cmd run build`、`git diff --check`。

---

## 9. 实现落点

| 落点 | 变更 |
| --- | --- |
| `packages/kernel/src/services/scene-model-context.ts`（新建） | model 授权 Schema、摘要 Schema、稳定码、纯校验与摘要构造；v1.2 加 `deriveSceneModelAuthorization` 与 `SceneModelSuggestionSchema`/`buildSceneModelSuggestion` |
| `packages/kernel/src/schema/scene-instance.ts` | 实例/创建/更新/摘要新增 model 字段；合并、关闭、范围变更回 draft |
| `scripts/build-kernel-main.cjs` / `scripts/kernel-main-entry.ts` | sources 与导出登记（零 diff 门禁） |
| `electron/lib/erasure/erasure-scene-instances.cjs` | `INSTANCE_KEYS` / `SCOPE_SUMMARY_KEYS` 加新键；旧档补齐；擦除键表同步 |
| `electron/lib/scene/scene-run-scope.cjs` | `planRunScope` 第 7 步 model 核验；返回 `sceneModelContext`/`sceneModelSuggestion`；`buildSceneModelLookup` 供 `ever_supporting_evidence_ids`（读三层关联体）与 `content_excerpt`；`enforceRunScope` 兼容封装必须回传建议 |
| `electron/main.cjs` | 预览 `scene_scope.model_context`/`model_suggestion`；启动 `scopeSummary.model_context`；`deriveSceneModelAuthorizations` 在创建/更新写入口核定授权（v1.2） |
| `apps/web/src/pages/GrowthPage.tsx` | 当前认识 + 历史版本链 + 出处/反证/范围展示 |
| `apps/web/src/pages/SceneInstancesPage.tsx` | 场景 model 授权勾选、详情、编辑移除 |
| `apps/web/src/lib/data-command.ts` / `scene-instances.ts` | 预览/摘要/创建/更新类型与透传 |
| `scripts/verify-p22-scene-instances.cjs` | 冻结键表加 `model_context`，旧档补齐断言 |

> 纪律：新增 kernel 源文件必须登记 `build-kernel-main.cjs` 的 `sources` 与 `kernel-main-entry.ts` 导出；新增字段必须同步 erasure 键表与 P22 冻结专项；`main.cjs` 顶层辅助函数自带 `require`（本文件无 `'use strict'`，同类缺陷已踩多次）。

---

## 10. 交付节奏

1. 先写契约（本文件）→ 实现 kernel 纯函数与字段；
2. 主进程 plan 核验与预览/启动接线；
3. Web 成长页版本链 + 场景 model 授权；
4. 定向专项 + 真机 E2E（一次集中验收，四组场景）；
5. 全量回归 + 清单 + HANDOVER + 三笔提交（feat/test/docs @ milestone/m3）+ memory；
6. 汇报停 `REVIEW REQUIRED`，交用户独立复验；签认后才落 `P13 PASSED / FROZEN @ <提交>`。
