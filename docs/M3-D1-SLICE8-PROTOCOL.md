# M3·D1 第八纵切协议（8A 用户复盘闭环 / 8B AI 认识候选后置）

> 状态：**8A 协议已按第三轮评审四项语义修订，用户已授权直接编码，无需逐句复签；8B 后置，待存储前提核清。**
> 全程 8A **不调用任何模型**。依据：第七纵切第二/三轮评审（字段唯一事实源、补充与修订分离、
> 一次提交多事件可审计、AI 候选不得制造第二事实源、非强迫与隐私验收）。

## 0. 三条人性原则

1. **完成、解释、重新理解是三个不同时间点的自主行为**：系统允许它们分别发生，不要求同时发生。
2. **先生活、后理解**：可先把行动标记 done，之后任意时间补复盘，也可以永远不补。
3. **用户复盘是用户原始内容，不是 AI Candidate**：8A 全程零模型调用；模型失败/断网不影响完成与复盘。

---

## 1. 字段所有权（P0-1，唯一事实源）

| 对象 | 只拥有 | 明确不拥有 |
|---|---|---|
| **Action** | 行动事实：`action_status`、`completed_at`、`commitment_ref_id`、`completion_mode`（完成方式） | 备注正文、gap、出口、任何解释/判断字段、复盘正文 |
| **Reflection** | 解释与复盘内容：用户原文 `content`、`source`、`gap_reason`、`next_resolution`、版本信息、关联 `action_ref_id` | 行动状态、完成时间（这些只在 Action 上） |

- Action **不复制**复盘正文与判断字段；"这条行动有哪些复盘/备注"由投影层用 `reflection.action_ref_id` **反查**得到，
  因此天然支持一条 Action 多条 Reflection，**不在 Action 上锁死单个 reflection_ref_id**。
- **brief（简短完成）也产生一条轻量 Reflection**：`reflection_kind='completion-note'`，承载 result_note/gap/出口；
  Action 上只留完成事实与 `completion_mode='brief'`。brief 不再把备注/gap/出口作为 Action 的长期权威字段。
- **历史兼容（不静默双写）**：旧 CompleteAction 已把 `result_note/gap_reason/next_resolution` 写在 Action 上。
  - 读取期：投影层对这些**遗留字段做兼容回显**（标记 legacy，只读）；
  - D2 迁移：把 Action 上的遗留 brief 字段**一次性转换为 completion-note Reflection**，随后从 Action 移除；
  - 8A 新写入**只写 Reflection**，不双写 Action，避免两个版本的"我为什么没做到、下一步怎么办"。

### Reflection 对象结构（不可变行，修订见 §3）

```
Reflection {
  id, type:'reflection',
  reflection_kind: 'completion-note' | 'full-reflection', // brief 轻量备注 | 完整复盘
  reflection_series_id: uuid,        // 同一逻辑复盘的版本链；新增独立复盘=新 series
  version: number,                   // 从 1 起；Revise 追加 version+1，旧行保留不覆盖
  revision_of: uuid | null,          // 本版本修订自哪一版（首版为 null）
  action_ref_id: uuid,               // 关联已完成 Action
  author: 'user',
  content: string | null,            // 用户原文；纯标签 brief 可为 null
  source: 'brief' | 'six-questions' | 'freeform',
  answers?: Record<questionId,string>,
  gap_reason: GAP_REASON | null,
  next_resolution: NEXT_RESOLUTION | null,
  sensitivity_floor: 'personal-reflection', // 有效敏感等级不低于"个人反思内容"
  created_at
}
```

---

## 2. 8A 命令一：CompleteActionWithReflection（完成当下即完整复盘）

strict 输入，`completion_mode='with_reflection'`；未知字段拒绝；任何 AI/insight 字段出现即拒绝。

### 一次提交（**一个 commit_id、generation 只 +1**）原子产出

| 事实 | 落盘 | 事件（稳定有序 seq） |
|---|---|---|
| 行动完成 | Action update：pending/in-progress→done、completed_at、completion_mode | 事件1 `updated`(action)，payload.completion=true（action_completed） |
| 复盘创建 | Reflection upsert：full-reflection v1 | 事件2 `created`(reflection)（reflection_created） |

- 两个事件**各自独立可审计**（不能把 Reflection 创建只藏在 action 事件 payload 里）；seq 连续、顺序确定（先 action 后 reflection）。
- 任一对象/事件写入失败 → 整体不生效（方案 A 多文件事务）。
- 状态机：仅 pending/in-progress；done/cancelled→ERR_INVALID_STATE；非 action→ERR_NOT_FOUND。
- **不改 Goal/Commitment，不产认识候选。**
- 幂等：同键同载荷重放回**第一次完整回执**（含 action 与 reflection 两份结果），不增加任何对象/事件、generation 不变。

### brief 路径（沿用 CompleteAction，按 §1 调整）
`completion_mode='brief'`：同样一个 commit、generation+1，产出 Action 完成事实 + 一条 completion-note Reflection +
两个有序事件；direct 仍只产 Action + 一个完成事件。

---

## 3. 8A 命令二/三：补充复盘 与 修订复盘（P0-2 拆分，不混用）

### AddReflectionToCompletedAction —— 过段时间产生"新的理解"（新增，不改历史）
- 前置：目标是 action 且 `action_status='done'`；未完成→ERR_INVALID_STATE（应走完成命令）；非 action→ERR_NOT_FOUND。
- 产出：**新增一条独立 Reflection**（新 `reflection_series_id`、v1、revision_of=null），事件 `created`(reflection)。
- **不修改、不覆盖任何历史 Reflection**；**不重完成行动**（不动 action_status/completed_at），不改 Goal/Commitment。
- 一条 Action **允许多条** Reflection（"后来重新理解当时行动"本身是成长证据）。
- 幂等：重放不产生第二条。

### ReviseReflection —— 修改同一份复盘（订正/改写，版本链）
- 输入必须指定 `reflection_id`（或 series）+ `expected_version`。
- 产出：在同一 `reflection_series_id` 下**追加 version+1 的新不可变行**（revision_of=上一版 id），
  事件 `reflection-revised`（带 from/to digest）；**首版原文保留、不被覆盖或伪装**。
- `expected_version` 与当前最新不符 → ERR_VERSION_CONFLICT（乐观并发）。
- 改错别字与"产生新理解"分开：后者用 Add，前者用 Revise。

---

## 4. 一次提交的多事件语义（P0-3）

- 一次领域命令 = 一次 `commit_id`、generation 恰好推进一次；命令内多个对象/事件在同一事务原子提交。
- 事件可审计：至少能分别查到 action_completed 与 reflection_created（允许两个事件，或一个**结构化复合领域事件**，
  但复合事件也必须让两项事实可被独立查询，不得把 reflection 只埋进不可检索的 payload）。8A 采用两个事件。
- seq 稳定、顺序确定；崩溃恢复后"要么都在、要么都不在"；幂等重放返回第一次完整回执。

---

## 5. 8A / 8B 拆分（P0-4，避免新双事实源）

### 8A：用户复盘闭环（本纵切实现，全程零模型）
- CompleteActionWithReflection、AddReflectionToCompletedAction、ReviseReflection；brief 的 completion-note 化。
- 不接任何 AI 调用。

### 8B：AI 认识候选（**后置**，前提不满足不启动）
只有当以下四者都完成**文件权威存储迁移**后才接入：CandidateEnvelope、云端授权记录、context_used 回执、
AI 请求幂等状态。当前 CandidateEnvelope 主要在渲染内存/legacy 路径，**8B 暂不做**，不得为演示制造第二事实源。
8B 约束（届时生效）：用户主动请求、保存复盘不自动触发；AI 失败不改 Reflection；候选确认前不进认识层；
完成/复盘命令重放绝不重复请求模型。

---

## 6. 隐私与非强迫验收（8A 必测）

- [ ] 用户可 direct 直接完成，**永不强制复盘**；可稍后 Add，也可永远不补。
- [ ] Reflection **原文不进入**事件 payload、日志、WriteReceipt、错误信息（事件只含 id + sha256 digest + 类型/时间/关联）。
- [ ] Reflection 自动获得不低于 `personal-reflection` 的有效敏感等级（主进程只升不降）。
- [ ] 关联 withdrawn Commitment 的 Action 仍可完成与复盘。
- [ ] 复盘不自动修改 Goal、Commitment 或个人模型。
- [ ] 一条 Action 多条 Add、以及 Revise 版本链：历史版本均可追溯，首版不被覆盖。
- [ ] **删除 Action 时 Reflection 的处置不在 8A 自行决定**，交给 ErasureRequest / D3b 策略（本纵切不写死级联删除）。
- [ ] 崩溃点注入：Action 写完/Reflection 未写等中途崩溃后，重启要么都在要么都不在；重放不重复。

## 7. 与已实现路径的关系

| 场景 | 命令 | 8A 后归属 |
|---|---|---|
| L0 直接完成 | CompleteAction('direct') | 只 Action+完成事件（已实现，不变） |
| 简短完成（备注/差距/出口） | CompleteAction('brief') | Action 事实 + completion-note Reflection（**8A 调整所有权**） |
| 完成当下完整复盘 | CompleteActionWithReflection | 8A 新增 |
| 已完成后补一条新理解 | AddReflectionToCompletedAction | 8A 新增 |
| 订正同一份复盘 | ReviseReflection | 8A 新增 |
| AI 认识候选 | RequestInsightCandidate | 8B 后置 |

编码同步项：解除 finishActionFile 对 reflection 的 NotMigrated 拦截（改走新命令）；投影层新增
"按 action_ref_id 反查 reflection/备注"并兼容旧 Action 遗留字段（只读）；CompleteAction 的
'with_reflection' 未就绪分支替换为真实命令。
