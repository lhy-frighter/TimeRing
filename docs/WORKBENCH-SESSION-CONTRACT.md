# 临时工作台会话 · 持久化契约（v2.1d 定稿）

2026-11-24 · v1 报审 → 用户裁决通过，附两点修正：**TTL 7 天 → 30 天**；**WorkbenchSessionUpdate 允许追忆附加材料，但每次改动必须留下序号、时间、字段与内容的溯源记录**。本页为实施唯一契约，整片实现、整片交付。

2026-11-24 · v2.1（退回集中收口，按四项边界复验修订）：**①能力引用放宽为非空字符串（≤120，允许 `builtin.*` 等非 UUID 能力 ID）**；**②新增 `pending_action` 字段承载「行动已提交、挂接未落定」崩溃窗口的恢复凭据（会话绑定幂等键 `wb-action:<session_id>`）**；**③状态机补 `running → awaiting_confirmation` 重确认转换**；**④归档改为主进程核定（活体/类型/归属校验 + 服务端生成 `archived_refs` 与回执 + 归档即清理临时内容并退出实例）**；**⑤放弃接通运行终止（`run_id` → AgentRunBroker.cancelRun）**；**⑥擦除归属补齐确认快照知识与锚点，且覆盖过期但仍在盘的会话**。

2026-11-24 · v2.1a（二次退回集中收口，按独立复验结果修订）：**①行动恢复以权威落盘为准**——`CreateAction` 幂等命中必须经存储层按幂等键解析**原始行动对象**（内联事件 → 三层关联体逐层回溯，`getObjectIdByIdempotencyKey`），解析不到即 fail-closed `ERR_IDEMPOTENCY_ORIGINAL_MISSING`，绝不返回重放构造的幽灵对象；UI 仅在主进程权威确认（Get 读回 `phase=action_created` 且 `saved_action_id` 一致）后才显示恢复成功；**会话提交意图（`pending_action`）落盘失败时先中止提交行动**。**②放弃回执如实区分**——放弃先核对会话存在性/版本/运行归属（`getRunState`），按 Broker 实际终态回读 `run_outcome{requested,status_after,note}`，区分「已请求取消（终止未确认）／已确认终止／运行记录不存在／不属于本会话（`ERR_AGENT_RUN_MISMATCH`）」；取消动作之前完成全部核验。**③归档以用户确认的清单为准**——归档面板读模型两轮一致（`archiveListStable`）方可归档，刷新保留用户已作勾选；主进程逐 ID 核验并生成镜像 `archived_refs`；归档成功即退出实例；同一窗口归档后再完成新任务落入**新会话**，旧实例不可再被挂接。**④旧档兼容**——同 `schema_version:1` 缺 `pending_action` 的 v2.0 会话按可选字段读时归一（`pending_action:null`），其余字段仍严格校验；恢复与擦除路径均兼容旧档。

2026-11-24 · v2.1b（第三轮补验，按定向复验结果修订）：**①运行归属改为按会话实例核验**——`AgentRunStart` 携带 `workbench_session_id`，主进程在启动成功后登记**权威绑定台账** `run_id → {window_id, workbench_session_id}`（该字段在进入 Broker 前被剥离，Broker/内核契约不变）；`WorkbenchSessionAbandon` 携带 `run_id` 时以绑定为唯一判据，绑定的窗口或会话任一不符 → `ERR_AGENT_RUN_MISMATCH`（旧判据比对 `task_directive.request_text`，对「同窗口同需求文本、不同会话」失效）。无绑定的历史运行退回原需求文本比对（向后兼容）。**②手动草稿路径的中断同属崩溃窗口**——手动提交先写 `pending_action` 再 `CreateAction` 再 `AttachAction`，中断点落在 `awaiting_confirmation` 相位；恢复判据从 `running/action_created` 扩为 `running/action_created/awaiting_confirmation` 且 `pending_action` 未消费，一律走「按原 ID 找回 + 补挂接」而非「重新确认装配」。

2026-11-25 · v2.1c（第四轮退回，只收口运行归属一项）：v2.1b 的绑定是**启动后才登记**的，且允许启动不带会话 ID——于是「A 启动时省略会话 ID」会让绑定缺失并退回需求文本比对，「A 启动时改传一个真实存在的 B 会话 ID」只被检查「会话是否存在」。两条路径都能让 B 的放弃把 A 误杀。v2.1c 把归属前移到**签发**：**①确认单事实新增 `workbench_session_id`**——`ScenarioConfirmRun` 必须携带该字段，缺 → `ERR_AGENT_RUN_UNBOUND`；会话不存在 → `ERR_SESSION_NOT_FOUND`；已归档/已放弃 → `ERR_SESSION_TERMINAL`；该值进入确认单 `facts` 并参与 `confirmation_id` 派生。**②启动即核验**——`action_step_draft` 运行缺 `workbench_session_id` 一律拒绝启动（`ERR_AGENT_RUN_UNBOUND`，不产生任何运行）；该值作为确认单事实参与 `consumeScenarioConfirmation` 逐项核验，**改绑**（拿 B 的会话启动 A 的确认单）→ `ERR_SCENARIO_CONFIRMATION_MISMATCH`。**③放弃只认已证实的归属**——`WorkbenchSessionAbandon` 删除「绑定缺失退回 `request_text` 比对」的兜底路径，绑定缺失一律 `ERR_AGENT_RUN_MISMATCH`「会话归属未登记，拒绝终止」；归属相符时取消运行并释放绑定。

2026-11-25 · v2.1d（W4 启动授权卡，按独立复验结果收口三项）：**①授权状态严格限于当前请求**——`AgentRunStart` 的 `scenarioAuthorization` 改为分支内 `let` 声明并从 `null` 起算（此前直接赋值，本文件所在进程无 `'use strict'`，会落成隐式全局，使后续普通思辨运行的票据带着上一轮的 `confirmation_id` 与路由承诺）；Broker 侧本来就只在本次 `startRun` 的 `controlledRequest` 内使用、用后即弃，不缓存、不跨运行复用。**②只有主进程核验通过的确认单能建立工作台运行归属**——绑定登记条件从「带 `workbench_session_id` 即登记」收紧为 `isConfirmedScenarioRun && workbench_session_id && run_id`（`isConfirmedScenarioRun` 即 `task_directive.expected_output === 'action_step_draft'`）；普通思辨请求自带工作台 ID 不再获得该工作台的取消权，但它照样能在原入口（`AgentRunCancel`，按 `run_id` + 窗口）取消。运行摘要新增 `scenario_authorized`（布尔），使「本运行是否由已核验确认单授权」在真机上可观测。**③消费确认单并启动前重读会话**——`action_step_draft` 分支在 `consumeScenarioConfirmation` **之前**读会话：不存在/已过期 → `ERR_SESSION_NOT_FOUND`；`archived`/`abandoned` → `ERR_SESSION_TERMINAL`。拒绝发生在消费之前（确认单不被白白消耗）与 `startRun` 之前（运行数不增、模型外发为零）。

## 1. 归属

| 项 | 决定 | 理由 |
|---|---|---|
| 存储形态 | **独立文件 `growth-data/workbench-sessions.json`**，不入 kernel 十二类正式对象 | 工作台实例是**临时域**（短暂、完成即销毁），与 `growth-drafts.json` 同类：有 TTL、有擦除闭包、不进成长档案导出。归档后用户保留的是**既有正式对象**（行动/复盘/知识），不是实例本身 |
| 写者 | 主进程单一写者（与 drafts 同模式：单写队列 + `writeFileAtomicFsync`） | 满足「由既有档案的主进程单一写者管理实例」 |
| 读取 | 渲染端经 `gp:data:command` 只读命令取列表/单条；不直读文件 | 与既有命令面一致 |
| 状态权威 | kernel 纯状态机 `transitionWorkbenchSession(session, intent)`：启动/等待确认/执行/退出/归档全部是显式转换，非法转换抛稳定码 | 方案 §2 要求「权威会话状态与界面步骤分开，用纯状态转换描述」 |

## 2. 字段与状态表

### 2.1 文件信封

```json
{ "schema_version": 1, "sessions": [ WorkbenchSessionRecord, ... ] }
```

严格校验：未知 `schema_version` 拒读（ERR_STORAGE_SCHEMA_UNSUPPORTED）；每条记录固定键集合，未知键拒绝。

### 2.2 WorkbenchSessionRecord（恢复所需最小集）

| 字段 | 类型 | 说明 |
|---|---|---|
| `session_id` | UUID | 稳定 ID，同名任务按 ID 区分 |
| `title` | string ≤200 | 需求摘要（对话发起时取首句/指定名） |
| `request_text` | string ≤16K | 完整需求文本；恢复时读回（含编辑后的版本）；归档清理后为空串 |
| `origin` | `'chat' \| 'workbench'` | 发起入口（P1：对话明确发起） |
| `source_thread_id` / `source_message_id` | string ≤120 \| null | **V5 新增可选来源身份**：仅定位原讨论/原回复，缺省按 `null` 读取；不复制消息正文，归档时清空 |
| `phase` | enum | 见 2.3 状态机 |
| `selected_material_ids` | string[] | 显式选择的资料引用（只存 ID，不存正文） |
| `selected_capability_ids` | string[] ≤120 字符 | 显式选择的能力；**v2.1：非空字符串即可（允许 `builtin.deterministic-filter` 等内置能力 ID，不要求 UUID）** |
| `confirmed_snapshot` | `{ request_text, capability_ids, knowledge_ids, anchor } \| null` | 确认快照（用户选了什么的记录）；**不含 confirmation_id/票据/授权**；**擦除归属集合包含其 `knowledge_ids` 与 `anchor`（v2.1）** |
| `pending_action` | `{ title, due_date } \| null` | **v2.1 新增**：行动提交意图（崩溃窗口恢复凭据）。`CreateAction` 提交前写入；`AttachAction` 落定后消费置 `null`；归档/放弃清理 |
| `run_status` | `{ run_id, status, steps, ended_at } \| null` | 运行**终态最小摘要**（如实标示中断/完成）；不含模型输入输出原文 |
| `saved_action_id` | UUID \| null | 已确认行动回执 ID（出处锚点） |
| `reflection_ids` | UUID[] | 该行动下已落定的复盘 |
| `keep_plan` | `{ action_ids, reflection_ids, knowledge_ids } \| null` | 归档保留清单（归档前由用户逐类勾选） |
| `archived_refs` | `[{ kind, id, title }] \| null` | 归档落定的成果引用；**v2.1：由主进程核定生成，与 `keep_plan` 一一镜像（id 集 + kind 全等），不自报** |
| `created_at` / `updated_at` | ISO UTC | |
| `revision` | int ≥1 | 每次成功命令 +1；`WorkbenchSessionUpdate` 携带 `base_revision` 做乐观并发 |
| `change_log` | `ChangeLogEntry[]` | **溯源记录（v2 新增）**：每次改动一条，见 2.4 |
| `expires_at` | ISO UTC \| null | TTL，默认创建后 **30 天**（v2 修订：原 7 天）；未归档实例过期后只读排除，可清理 |
| `failure_note` | string \| null | 中断/失败的如实标示（如「行动已提交但关联未落定」） |

**明确不持久化**：预览正文与 delivered_items/projection_commitment（恢复后按当前资料与权限**重算预览**）、模型输入输出原文、API 凭据、场景确认单（confirmation_id）、外发授权票据、Agent 运行的过程态。

### 2.4 ChangeLogEntry（v2 新增：改动溯源）

`WorkbenchSessionUpdate`（及其他改变记录的命令）每次成功落盘追加一条：

```json
{ "seq": 3, "at": "2026-11-24T03:12:45.000Z", "actor": "user",
  "intent": "append_materials", "fields": ["selected_material_ids"],
  "detail": "追忆附加材料 2 项：doc_9f…、doc_c3…" }
```

| 字段 | 说明 |
|---|---|
| `seq` | 会话内单调递增序号（1 起，跨命令连续） |
| `at` | 变更时刻 ISO UTC |
| `actor` | `'user' \| 'system'` |
| `intent` | 变更意图：`create` / `append_materials` / `append_capabilities` / `set_selection` / `phase_transition` / `attach_action` / `run_ended` / `archive` / `abandon` |
| `fields` | 被改变的字段名列表 |
| `detail` | 人读摘要：改了什么、从什么到什么（引用类只记 ID 与数量，不嵌正文） |

- `seq` 由存储层在单写队列内分配，保证连续无空洞；`change_log` 只追加不删改。
- 归档后 `change_log` 随实例进入终态快照，作为「成果从哪来」的辅助溯源。

### 2.3 状态机（纯转换表）

```
draft ──预览成功──▶ awaiting_confirmation ──用户确认+启动──▶ running
   ▲                      ▲    │                                │
   │                      │    └──运行失败/取消（如实标示，可重试）◀─┘
   │                      │         ▲                            │
   │                      │         └──运行中断后重新确认（v2.1：显式重试）──┘
   │                      │                                      │
   └──────────────────────┴──────── 拿到行动回执 ──────▶ action_created
                                                               │
                                         用户勾选保留清单+确认归档 ▼
                                                          archived（终态）
任意非 archived 状态 ──▶ abandoned（用户放弃；接通运行终止；已确认行动仍由既有行动流程管理）
```

- `awaiting_confirmation` 在重启后**仍等待确认**：旧确认单/票据不恢复，须重新确认（旧授权不可复用）。
- `running` 中断恢复后如实标示「上次运行未完成」，提供**双出路**：重新「确认发送范围」（`running → awaiting_confirmation`，v2.1 放行的显式重试转换）或手动填写行动草稿；恢复过程外发次数为零。
- **崩溃窗口（v2.1 / v2.1b）**：`running / action_created / awaiting_confirmation` 且 `pending_action` 未消费时恢复，UI 以会话绑定幂等键 `wb-action:<session_id>` 重放 `CreateAction`（命中 `existing:true` 原行动）→ 补 `AttachAction` → 回到 `action_created`；正式行动总数仍为一条。**v2.1b**：手动草稿路径先写 `pending_action` 再 `CreateAction` 再 `AttachAction`，中断点会落在 `awaiting_confirmation`，该相位同样属崩溃窗口——一律走「按原 ID 找回 + 补挂接」，不得当作「等待确认」重新装配（否则原行动失去关联）。
- `action_created` 且 `saved_action_id` 已落定才允许进入归档流程。

## 3. 命令与幂等边界

新增领域命令（进 `RENDERER_DOMAIN_COMMANDS` 白名单 + 主进程单写队列 + 指纹幂等）：

| 命令 | 幂等边界 |
|---|---|
| `WorkbenchSessionCreate` | 幂等键 = 调用方键；同键重放返回原 session；落盘即写 `seq=1` 的 `create` 溯源记录 |
| `WorkbenchSessionUpdate` | 携带 `base_revision`（乐观并发）；仅允许合法状态转换。**v2**：支持追忆附加材料（`append_material_ids` / `append_capability_ids`，向既有选择**追加**不去重不覆盖）与显式重选（`set` 语义）；每次成功更新在同一事务内追加 `change_log` 条目（seq 连续）。**v2.1**：可写 `pending_action`（行动提交意图，崩溃窗口恢复凭据） |
| `WorkbenchSessionAttachAction` | 同一 session 重复 attach **同一** action → 幂等命中返回原回执；attach **不同** action → 拒绝 `ERR_SESSION_ACTION_CONFLICT`（防重复创建/丢失关联）；消费 `pending_action`（置 null）；落 `attach_action` 溯源记录 |
| `WorkbenchSessionArchive` | **v2.1：主进程核定**——先读当前会话；已归档时按「回执一致（客户端回传回执或 UI 重试载荷重算回执）+ `keep_plan` 一致」判幂等（`existing:true`），否则 `ERR_SESSION_ARCHIVE_CONFLICT`；未归档时逐类核验活体/类型/归属（行动必须= `saved_action_id`、复盘必须挂在该行动、知识必须在确认快照或所选资料范围内），由**主进程生成** `archived_refs`（与 `keep_plan` 一一镜像）与归档回执 `arch-<session_id>-<base_revision>`；落 `archive` 溯源记录 |
| `WorkbenchSessionAbandon` | 幂等；**v2.1：携带 `run_id` 时先经 AgentRunBroker 终止运行**（迟到候选不回页、业务写入为零，取消失败不阻断放弃落库）；**v2.1a：取消动作之前先核验**——会话存在性（`ERR_SESSION_NOT_FOUND`）、版本（`base_revision` 不符 → `ERR_SESSION_REVISION_CONFLICT`）、运行归属（`getRunState`：运行不存在 → `run_outcome.requested=false` + 注明「运行记录不存在」；不属于当前窗口 → `ERR_AGENT_RUN_UNKNOWN`；**v2.1b：与本会话的权威绑定不符 → `ERR_AGENT_RUN_MISMATCH`**），再 `cancelRun` 并按 Broker 实际终态回读 `run_outcome{requested,status_after,note}`，如实区分「已请求取消（终止未确认）／已确认终止／运行已结束」；收敛临时运行与草稿，不清除已确认行动；落 `abandon` 溯源记录。**v2.1c：绑定缺失不再退回需求文本比对**——归属未登记一律 `ERR_AGENT_RUN_MISMATCH`（「该运行的会话归属未登记……拒绝终止」），只有归属已证实的运行可被终止；终止请求发出后释放该绑定 |
| `ScenarioConfirmRun`（v2.1c 强制绑定） | **v2.1c**：必须携带 `workbench_session_id`——缺 → `ERR_AGENT_RUN_UNBOUND`；会话不存在 → `ERR_SESSION_NOT_FOUND`；已归档/已放弃 → `ERR_SESSION_TERMINAL`。该值进入确认单 `facts.workbench_session_id` 并参与 `confirmation_id` 派生（同一批事实换会话 → 换 id） |
| `AgentRunStart`（既有命令，v2.1b 扩展入参 / v2.1c 强制绑定） | **v2.1c**：`task_directive.expected_output==='action_step_draft'` 的运行**必须**携带 `workbench_session_id`，缺 → `ERR_AGENT_RUN_UNBOUND` 且不产生任何运行；该值作为确认单事实参与 `consumeScenarioConfirmation` 逐项核验，与签发时签入的会话不符（改绑）→ `ERR_SCENARIO_CONFIRMATION_MISMATCH`。会话不存在 → `ERR_SESSION_NOT_FOUND`。启动成功后登记**权威绑定台账** `run_id → {window_id, workbench_session_id}`；该字段在进入 Broker 前被剥离，Broker/内核契约不变。放弃时以绑定为唯一归属判据（同窗口同需求文本的另一个会话不能误杀本运行）。**v2.1d**：绑定登记收紧为「确认单已核验通过且 `expected_output==='action_step_draft'`」——普通思辨自带 `workbench_session_id` 不再登记归属（该工作台因此不能取消它，原入口仍可取消）；`scenarioAuthorization` 每请求从 `null` 重新签发（不再落成隐式全局跨请求残留）；`action_step_draft` 分支在消费确认单**之前**重读会话，不存在/过期 → `ERR_SESSION_NOT_FOUND`、已归档/已放弃 → `ERR_SESSION_TERMINAL`，旧确认单零启动且运行数不增；运行摘要新增 `scenario_authorized` |

读命令：`WorkbenchSessionList`（活跃+近期归档/放弃摘要）、`WorkbenchSessionGet`（按 ID）。

**故障窗口（开工卡边界 3，v2.1 落地）**：行动已提交但 `AttachAction` 未落定时，会话记录先落 `pending_action`（提交意图），`CreateAction` 使用**会话绑定幂等键 `wb-action:<session_id>`**。恢复路径 = 重放同一幂等键 → 命中既有行动（`existing:true`，原 ID）→ 再 `AttachAction`（消费 `pending_action`）。全程只找回原行动，不重复创建；编辑后的 `request_text` 一并读回。**v2.1a**：幂等命中由存储层 `getObjectIdByIdempotencyKey` 权威解析原始对象（内联事件 → 三层关联体逐层回溯），解析不到 fail-closed `ERR_IDEMPOTENCY_ORIGINAL_MISSING`（如原行动已被擦除），绝不返回重放构造的幽灵对象；UI 侧 `pending_action` 落盘失败时**先中止提交行动**（无恢复凭据不裸奔），仅在主进程权威确认（Get 读回 `phase=action_created` 且 `saved_action_id` 一致）后显示恢复成功；模型草稿与手动草稿两条路径均走同一权威挂接。**v2.1b**：两条路径的中断点集合统一为 `running / action_created / awaiting_confirmation`——手动路径的中断落在 `awaiting_confirmation`，恢复必须识别 `pending_action` 并走找回，不能当「等待确认」重新装配。

## 4. 升级读取 / 导出导入 / 撤销与擦除

- **升级读取**：信封 `schema_version` 分支；v1 之内新增可选字段须向后兼容（旧键缺失给默认值），跨版本拒读并提示迁移。**v2.1a**：v2.0 旧档（同 `schema_version:1`、记录缺 `pending_action` 键）按可选字段读时归一 `pending_action:null`，其余字段仍严格校验（未知键仍拒绝）；会话查询、UI 恢复与擦除归属均兼容旧档。
- **导出导入**：临时实例**不进**成长档案 portable 导出（同 drafts 口径）；归档后的成果（行动/复盘/知识）本就是正式对象，随既有导出。
- **撤销**：来源行动/复盘被擦除后，`WorkbenchSessionGet/List` 对失效引用返回 `stale:true` 标记，UI 沿用 W2 的「出处失效」提示收敛；召回侧按既有 D3b 规则收敛。
- **擦除**：`workbench-sessions.json` 纳入 **drafts_and_temp 同类闭包**（新增分区项 `workbench_sessions`）：硬删除时清除临时实例文件内容；`target_kinds` 登记 `workbench_session`；归档保留的正式对象按既有对象擦除路由不变。**v2.1**：①会话引用收集（`sessionReferences`）覆盖 `saved_action_id`、`reflection_ids`、`keep_plan` 三组、`archived_refs[].id`、`selected_material_ids`、`selected_capability_ids`，以及**确认快照的 `knowledge_ids` 与 `anchor`**（仅存于快照的知识不漏出归属集合）；②擦除规划扫描**全部在盘会话（含已过 TTL 但未清理的）**，不只 TTL 内活跃会话——过期会话仍持有用户内容，来源被擦时一并收敛；每次业务擦除都与草稿同口径规划 `workbench_plan`（global=全文件清空 / subset=按引用归属过滤），与 `drafts_plan` 同事务执行与对账。

## 5. 与既有边界的关系

- **W1 链照旧**：材料推荐、装配、发送预览、Agent Broker、手动草稿、`CreateAction` 回执全部复用；页面 useState 的「权威部分」改为从 session 记录水合，预览/运行过程态仍在页面。
- **W2 回看照旧**：`ActionBackflowPanel` 按 `action_ref_id` 读回，归档成果从「此刻/知识」既有路径可见。
- **对话入口（V5）**：ChatPanel 在指定回复提供「整理成工作台」→ 并排编辑计划 → `WorkbenchSessionCreate(origin:'chat', source_thread_id, source_message_id)`；同一消息身份复用同一 session，成功后才导航。回对话按消息定位；重启后按主进程保存的来源身份续做。来源消息不可读时保留现有合法工作台内容并标明出处不可用，不回填已擦除正文。
- **Agent runs 内存 Map 不动**（P6 的持久化属第 2 段）；本片仅把运行**终态摘要**写进 session 记录。
