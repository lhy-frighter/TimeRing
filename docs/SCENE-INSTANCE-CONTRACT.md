# 长期场景实例 · 持久化契约（v2.4 定稿）

2026-11-26 · v2.4 报审：第二阶段第 2 段（P3 长期场景、P6 运行观察，为 P11/P12 提供接缝）。本片为实施唯一契约，整片实现、整片交付。

**v2.4 相对 v2.3 的一处收口**（五次真机复验发现的退出路径缺口，非新增功能）：

**「退出（不启动）」必须由主进程作废那张预览依据**（§3.2、§4.3）：v2.3 让预览成为可核验的短期依据，但**只有「重新预览」和「消费」两条路径会改它的状态**——点「退出（不启动）」只关面板（`setScopePreview(null)`），依据在台账里仍是可用态。真机反例：退出后面板关闭、`runs_total` 未变，随后提交**刚刚退出的同一张依据**，主进程照旧创建运行、`runs_total` +1。v2.4 新增 `ScenePreviewDiscard` 命令：渲染端退出时必须带 `preview_id` 调主进程，主进程先**核验归属**（窗口 + 受信会话必须与签发时一致），通过才把依据标 `discarded`；不存在/已过期 → `ERR_SCENE_PREVIEW_REQUIRED`，别的窗口或会话 → `ERR_SCENE_PREVIEW_MISMATCH`（且**不消费、不作废**那张有效依据）。于是退出与「重新预览」在依据状态上等价：旧 ID 一律落到 `ERR_SCENE_PREVIEW_DISCARDED`，零运行。

**v2.3 相对 v2.2 的一处收口**（四次真机复验发现的启动入口缺口，非新增功能）：

**预览与启动在主进程绑定到同一实例、配置修订与实际送达范围**（§1、§3.2、§4.2）：v2.2 的预览只是**读模型**——它展示保留/剔除，但启动入口并不认识「这张预览」。真机反例三连：①用**普通知识预览**（无实例身份）启动场景实例 B ②用 **A 的预览**启动 B ③对 B 预览后把 **B 的配置修订号从 2 改到 3**，再用旧预览启动 B——三条都成功创建运行（两份资料范围相同时，现有四元组承诺校验天然通过，因为它只比对外发集合与承诺，不比「谁预览的、哪一版配置」）。v2.3 引入**主进程签发的短期预览依据**（`scp-` 前缀，10 分钟 TTL）：签发时冻结 13 项事实（实例 ID、配置修订号、发起窗口、受信会话、用途、锚点类型与 ID、请求集合、请求能力、`selection_commitment`、`projection_commitment`、代次、实际送达集合），启动时逐项核验后才创建运行。依据**一次性**（消费即失效）、**可作废**（同窗口同实例重新预览会作废旧依据）、**会过期**；核验失败一律在 `broker.startRun` 之前返回稳定码，`runs_total` 不变。普通思辨预览与 W4 工作台入口不带实例身份，不签发依据、语义不变。

**v2.2 相对 v2.1 的两处收口**（三次真机复验发现的实际缺口，非新增功能）：

1. **归属寿命与「运行还能不能被读到」一致**（§1、§3.2）：v2.1 的归属只存在主进程台账里，而台账有上限（500）会淘汰已终态条目；Broker 的 `runs` 记录却永不删除。边界探针：第 501 条进入时最旧的归属被淘汰，同窗另一个实例又能读到它的终态。v2.2 把**归属写进 Broker 运行记录**（`runRecord.sceneOwnership`，随 `getRunState` 回传 `scene_ownership`），台账降为兜底来源；判定顺序 `brokerInstance || ledgerInstance`，两源冲突即拒。于是「运行还能读到」⇔「归属还能定位」，与台账容量无关。归属取证集中在 `electron/lib/scene/scene-run-bindings.cjs` 的 `resolveSceneRunOwnership`，读取与取消共用同一入口。
2. **桌面先看实际范围再确认启动**（§4.2）：v2.1 的界面在点「启动一次运行」之后才显示「剔除 1 条 / 保留 1 条」。v2.2 拆成两段显式动作：`gp-scene-instance-preview`（「查看实际范围」，只读、零运行）→ 预览面板列出保留项、剔除项与原因 → `gp-scene-instance-start`（「确认启动」）或 `gp-scene-instance-preview-discard`（退出，不启动）。确认前**重算一次预览**，集合/承诺/代次任一变化即刷新并要求再确认（本次不建运行）；锚点被剔除时给「改选锚点」入口。

**v2.1 相对 v2 的两处收口**（二次真机复验发现的实际缺口，非新增功能）：

1. **归属核验覆盖「缺省选择」与「终态」**（§3.2）：v2 的判据是「带了实例身份但不符才拒」，于是 ①省略 `scene_instance_id` 一律放行 ②省略 `run_id` 时取消会落到窗口当前运行（可跨实例取消）③摘要结算的 `finally` 直接释放归属，A 结算后 B 能读 A 的终态。v2.1 改为：读状态与取消**必须声明实例身份**（缺失即拒）；取消省略 `run_id` 时**先解析默认运行再核验归属**；结算后**不释放归属**，只标记 `terminal`（终态仍按原实例核验），台账按 FIFO 只淘汰已终态条目。普通思辨与 W4 运行无场景台账，语义不变。
2. **预览、启动、回执共用过滤后的实际送达集合**（§4.1）：v2 只在启动侧跑 `enforceRunScope`，预览仍按请求集合签发承诺；当绑定能力真实剔除条目时，启动集合与预览承诺不一致 → `ERR_AGENT_PREVIEW_STALE`，正常路径反而起不来。v2.1 让 `GetKnowledgeContextPackagePreview` 接受 `scene_instance_id` + `capability_ids`，走**同一套** `enforceRunScope`，用 `effective_selected_ids` 编译上下文包与投影承诺，并返回 `scene_scope`（保留/剔除/实际调用）；界面据此展示实际送达与剔除，并用同一集合启动。代次与承诺校验照旧保留。

**v2 相对 v1 的三处收口**（首次真机复验发现的实际缺口，非新增功能）：

1. **授权约束真实执行**（§4.1）：v1 只复核「实例自己声明的资料/能力此刻是否可用」，**不校验这次运行实际要外发的知识、锚点与请求能力是否落在实例授权范围内**，于是空权限实例也能拿别的实例的资料跑完并记 `completed`。v2 新增 `enforceRunScope`：请求能力 ⊆ 实例绑定、锚点 ∈ 外发集合、**每个待外发对象的资料出处 ⊆ 实例授权资料**（派生知识的 `source_document_ids` 一并追），任一不通过即拒绝启动且不创建运行。
2. **归属核验与关闭不交错**（§3.2）：v1 的 `AgentRunStatus`/`AgentRunCancel` 只按窗口 + `run_id`，同窗口另一实例能把 A 的运行取消掉；`SceneInstanceClose` 也不看是否有活动运行。v2 让读状态与取消都核验 `run_id → instance_id` 权威归属，并让关闭在存在 `running` 摘要时直接拒绝。
3. **回执可打开 + 配置可编辑**（§2.5、§3.1）：v1 只落 `receipt_available` 标志，重启后旧运行已从内存 Broker 消失，界面无法打开回执；配置也只有「追加」没有「移除/重绑」。v2 把**脱敏回执视图**随结算落盘（`receipt_view`，13 个字段，不含正文/提示/密钥），新增 `SceneRunSummaryGet` 只读命令；配置支持移除资料、移除能力、重绑能力版本，且**范围变更会把已进入实例退回草稿**，必须重新进入复核才能再跑。

与 W4 临时工作台的分工：`workbench-sessions.json` 是**临时域**（30 天 TTL、归档即销毁、不进成长档案导出）；`scene-instances.json` 是**长期域**（无 TTL、关闭后仍保留成果引用与能力配置、随成长档案长期存在）。两者共用「主进程单一写者 + 原子写 + 擦除闭包」的同一套纪律，但**生命周期、TTL、导出、关闭语义完全不同**，不可混用文件或命令。

## 1. 归属

| 项 | 决定 | 理由 |
|---|---|---|
| 存储形态 | **独立文件 `growth-data/scene-instances.json`**，实例与运行摘要同档，不进 kernel 十二类正式对象 | 场景实例是「长期配置 + 运行观察」的承载物，不是一次性的临时壳；但它也**不是**用户产出的事实本身（事实仍是行动/复盘/知识），故不占正式对象类型。同档保证实例与其运行摘要同写者、同一次原子写、同一擦除闭包，避免两个文件之间的顺序与漂移 |
| 写者 | 主进程单一写者（`enqueue` 单写队列 + `writeFileAtomicFsync`） | 与 drafts / workbench-sessions 同一纪律：任何渲染进程都不得直写文件 |
| 读取 | 渲染端经 `gp:data:command` 只读命令取列表/单条/运行摘要；不直读文件 | 与既有命令面一致 |
| 状态权威 | kernel 纯状态机 `applySceneInstance*` / `applySceneRunSummary*`：进入、暂停、重开、关闭、运行结算全部显式转换，非法转换抛稳定码 | 界面相位与权威相位分离，界面只是读模型 |
| 运行归属 | **v2.2：归属随 Broker 运行记录保存**（`runRecord.sceneOwnership = {instance_id, summary_id}`，`getRunState` 回传 `scene_ownership`），主进程台账 `run_id → {window_id, instance_id, summary_id, terminal}` 作为兜底来源（上限 500，FIFO 只淘汰已终态条目）；读取/取消统一走 `resolveSceneRunOwnership`，取证顺序 `brokerInstance \|\| ledgerInstance`，两源冲突即拒。**v2.3：归属之外再加一道「预览依据」**——`electron/lib/scene/scene-preview-ledger.cjs` 在主进程内存里保存短期依据（`scp-`，TTL 10 分钟），签发时冻结实例/配置修订/窗口/受信会话/实际送达范围及其承诺，启动前逐项核验 | 窗口 ID 或会话 ID 不能替代实例的受信归属（开工卡边界 3）；台账会淘汰而运行记录一直可读，归属寿命必须与「运行还能不能被读到」一致（三次复验边界反例）；**读模型不能当授权用**——预览面板展示的是范围，启动必须证明「这次启动用的就是那张预览、那个实例、那一版配置」（四次复验反例） |

## 2. 字段与状态表

### 2.1 文件信封

```json
{ "schema_version": 1, "instances": [ SceneInstance, ... ], "run_summaries": [ SceneRunSummary, ... ] }
```

严格校验：顶层只允许上述三个键；未知 `schema_version` 拒读；每条记录固定键集合，未知键拒绝；`instances` ≤ 200 条、`run_summaries` ≤ 2000 条；`instance_id` / `summary_id` 各自唯一。**旧档兼容**：缺 `run_summaries` 键时按 `[]` 读入（同 W4 `pending_action` 口径）。

### 2.2 SceneInstance（长期场景实例）

| 字段 | 类型 | 说明 |
|---|---|---|
| `instance_id` | UUID | 稳定 ID，同名场景按 ID 区分 |
| `title` | string 1..200 | 场景名（用户可改） |
| `purpose` | `'knowledge_review' \| 'world_exploration' \| 'external_signal_learning'` | 场景用途，决定进入时走哪条运行链 |
| `phase` | enum | 见 2.3 状态机 |
| `goal_text` | string ≤ 4000 | 这个长期场景要长期推进什么；**关闭时清空** |
| `material_authorizations` | `[{ document_id, authorized_at, source_digest \| null }]` ≤ 100 | 资料授权引用：**只存文档 ID + 授权时刻 + 授权当时的来源摘要，不存原文**；运行前按摘要与活体状态复核（P12） |
| `capability_bindings` | `[{ capability_id, capability_version, bound_at }]` ≤ 20 | 能力版本引用：登记 ID + 绑定当时的版本（P11）；运行前与注册中心当前版本比对，漂移即拒并给实际原因 |
| `cadence` | `{ enabled, kind: 'manual'\|'daily'\|'weekly', weekday: 1..7 \| null, note ≤ 200 }` | 周期设置随实例保存；**本片以主动进入 + 启动为入口，周期只作提醒口径**，不自动触发运行 |
| `outcome_refs` | `{ action_ids, reflection_ids, knowledge_ids }` 各 ≤ 50 | 正式成果引用（只存 ID）；**关闭后仍保留**——这是用户留下的东西 |
| `last_entered_at` | ISO \| null | 最近一次成功进入的时刻（进入=通过运行前复核的授权动作，票据不落盘） |
| `entry_count` | int ≥ 0 | 累计进入次数（可观测：重开是否重新授权） |
| `created_at` / `updated_at` | ISO UTC | |
| `revision` | int ≥ 1 | 每次成功命令 +1；所有变更命令携带 `base_revision` 做乐观并发 |
| `change_log` | `ChangeLogEntry[]` ≤ 200 | 每次改动一条，见 2.4 |
| `closed_at` | ISO \| null | 关闭时刻 |
| `close_reason` | string ≤ 500 \| null | 关闭原因（用户填） |
| `failure_note` | string ≤ 500 \| null | 中断/失败的如实标示（如「上次进程异常退出，本次运行按中断显示」） |

**无 `expires_at`**：长期对象不设 TTL。这是与 workbench-sessions 最本质的区别。

**明确不持久化**：资料原文、预览投影正文与 delivered_items、`selection_commitment` / `projection_commitment` 的完整载荷（运行摘要只留摘要值）、模型输入输出原文、API 凭据、场景确认单、一次性票据、Agent 运行过程态。

### 2.3 状态机（纯转换表）

```
draft ──进入（运行前复核通过）──▶ active ──暂停──▶ paused
                                     ▲                 │
                                     └──重开（重新复核）─┘
任意非 closed ──关闭（用户确认）──▶ closed（终态）
```

- `SCENE_INSTANCE_TRANSITIONS = { draft: ['active'], active: ['paused', 'draft'], paused: ['active'], closed: [] }`（v2 把 `active → draft` 加入转换表：**授权范围被编辑后必须回到草稿重新复核**）。
- **进入**（`SceneInstanceEnter`）：`draft` / `active` → `active`，`entry_count + 1`、写 `last_entered_at`；`paused` 拒绝（`ERR_SCENE_INSTANCE_PHASE`，须先重开）；`closed` 拒绝（`ERR_SCENE_INSTANCE_CLOSED`）。**进入前必须过运行前复核**（见 §4），复核不通过则不写相位、不推进 revision，直接返回实际原因。
- **暂停**（`SceneInstancePause`）：仅 `active`；暂停后**阻止新运行**（`AgentRunStart` 见 `phase !== 'active'` 一律拒绝），已在跑的运行不被强杀，按其真实终态结算。
- **重开**（`SceneInstanceResume`）：仅 `paused`；**不自动恢复任何授权**——`material_authorizations` 原样保留但下一次「进入」会重新复核，票据与确认单一律不恢复。
- **关闭**（`SceneInstanceClose`）：任意非 `closed` → `closed`；清空 `goal_text` 与 `material_authorizations`（临时读授权随实例收敛），保留 `capability_bindings` / `outcome_refs` / `title`；幂等（同 `base_revision` 重放返回 `existing: true`）。关闭不删除文件记录，不删除已产出的正式行动与复盘。**v2：存在 `running` 摘要时直接拒绝**（`ERR_SCENE_INSTANCE_RUNNING`），关闭与启动在权威层不交错——不存在「场景已关闭但运行继续跑到 completed」的路径。
- **编辑范围**（`SceneInstanceUpdate` 带 `remove_*` / `rebind_*`）：资料/能力实际发生变化且相位为 `active` 时，自动退回 `draft`（`fields` 含 `phase`），必须重新「进入」复核才能再跑；旧授权不会被新配置复用。
- 进入/暂停/重开/关闭每次成功都追加一条 `change_log`（`intent` = `enter` / `pause` / `resume` / `close`）。

### 2.4 ChangeLogEntry（改动溯源）

```json
{ "seq": 3, "at": "2026-11-25T03:12:45.000Z", "actor": "user",
  "intent": "enter", "fields": ["phase", "entry_count", "last_entered_at"],
  "detail": "进入场景：复核 2 项能力、3 份资料通过" }
```

| 字段 | 说明 |
|---|---|
| `seq` | 实例内单调递增序号（1 起，跨命令连续） |
| `at` | 变更时刻 ISO UTC |
| `actor` | `'user' \| 'system'` |
| `intent` | `create` / `update` / `enter` / `pause` / `resume` / `close` |
| `fields` | 被改变的字段名列表 |
| `detail` | 人读摘要：改了什么（引用类只记 ID 与数量，不嵌正文） |

`seq` 由存储层在单写队列内分配，保证连续无空洞；`change_log` 只追加不删改，超 200 条按 FIFO 截断。

### 2.5 SceneRunSummary（运行摘要）

| 字段 | 类型 | 说明 |
|---|---|---|
| `summary_id` | UUID | 摘要 ID；由主进程按 `deterministicUuid('scene-run:' + run_id)` 派生（同一运行重放同一条） |
| `instance_id` | UUID | 所属实例（**归属的唯一权威来源之一**） |
| `run_id` | string 1..120 | Broker / 场景运行的运行标识 |
| `run_kind` | `'agent_run' \| 'scene_run'` | 走 Pi Broker（受控 Agent 运行）还是场景运行 |
| `status` | `'running' \| 'completed' \| 'stopped' \| 'cancelled' \| 'failed' \| 'interrupted'` | 见 2.6 |
| `started_at` / `ended_at` | ISO UTC / ISO \| null | 开始与结束时刻 |
| `steps` | int ≥ 0 | 步数（Agent 运行 = `provider_requests + tool_calls`） |
| `scope_summary` | `{ request_digest, capability_ids, invoked_capability_ids, configured_material_count, material_count, delivered_knowledge_count, selection_commitment, projection_commitment }` | **使用范围摘要**：只存摘要值与计数（`request_digest` 是需求文本的 sha256 前缀），**不存正文/提示/密钥**。四类计数必须分开（v2）：`configured_material_count` / `material_count` = 实例配置的资料数；`delivered_knowledge_count` = **实际送达**给模型的条目数（= Broker `delivered_ids.length`，容器与 blocked 不计）；`capability_ids` = 本次**请求**的能力；`invoked_capability_ids` = 本次**实际调用**的能力（宿主执行证据，如真跑过的 `builtin.deterministic-filter`） |
| `receipt_available` | boolean | 回执可查标志 |
| `receipt_id` | string ≤ 120 \| null | 回执 ID（= `run_id`）；回执本体在既有 Broker 路径，**界面读的是落盘的 `receipt_view`** |
| `receipt_view` | `SceneRunReceiptView \| null` | **v2 新增**：脱敏回执视图，随结算落盘，冷重启后仍可打开。13 个字段：`status` / `started_at` / `finished_at` / `duration_ms` / `model_mode` / `engine_verified` / `worker_pid` / `steps{provider_requests,tool_calls}` / `candidates{emitted,accepted,rejected}` / `permissions{requested,denied,consumed}` / `context{anchor_id,generation,selection_commitment,delivered_count,blocked_count}` / `temp_dir_cleaned` / `error_code`。**不含**需求正文、模型提示、密钥、候选内容、投影正文。`interrupted` 或结算前崩溃 → `null`，界面如实显示「本次运行没有留下回执」 |
| `error_code` | UPPER_SNAKE ≤ 120 \| null | 稳定错误码；正常终态为 `null` |
| `note` | string ≤ 500 \| null | 面向用户的补充说明 |

- 每个实例保留最近 **200** 条摘要，全档上限 **2000** 条；超限按 `started_at` 升序淘汰最旧（`selectRetainedRunSummaries` 给出保留集合，存储层执行）。
- 摘要**只由主进程写入**：启动成功后写 `running`，Broker 终态回调结算终态；界面只读。
- **旧档兼容（v1 → v2）**：`scope_summary` 只有旧 5 键时按 `configured_material_count = delivered_knowledge_count = material_count`、`invoked_capability_ids = []` 补齐；缺 `receipt_view` 按 `null` 读入（`erasure-scene-instances.cjs` 的 `upgradeLegacyRunSummary` 在键集合校验前执行）。

### 2.6 运行状态与冷重启语义

| 状态 | 含义 | 冷重启后 |
|---|---|---|
| `running` | 已启动、未结算 | **进程正常退出前未结算 → 启动扫描一律改判 `interrupted`**，`note` = 「上次进程异常退出，本次运行按中断记录（如需继续请重新进入并授权）」。不猜终态、不补写回执 |
| `completed` | 正常完成（Broker `run_finished`） | 原样保留 |
| `stopped` | 按步停止（`run_stopped_after_step`） | 原样保留 |
| `cancelled` | 用户取消并已确认终止 | 原样保留；**迟到结果不覆盖**（见 §3） |
| `failed` | 失败（含超时/权限拒绝） | 原样保留 |
| `interrupted` | 中断（冷重启改判，或运行宿主丢失） | 终态；再次执行需重新「进入」授权 |

结算规则（`applySceneRunSummaryFinish`）：同终态重放幂等；异终态 → `ERR_SCENE_RUN_ALREADY_SETTLED`（迟到结果不得覆盖取消）；非终态入参 → `ERR_SCENE_RUN_STATUS_INVALID`。

## 3. 命令与幂等边界

新增领域命令（进 `RENDERER_DOMAIN_COMMANDS` 白名单 + 主进程单写队列 + 指纹幂等）：

| 命令 | 幂等边界 |
|---|---|
| `SceneInstanceCreate` | 幂等键 = 调用方键；`instance_id = deterministicUuid('scene-instance:' + 幂等键)`；同键重放返回原实例（`existing: true`）；落盘即写 `seq=1` 的 `create` 溯源 |
| `SceneInstanceUpdate` | 携带 `base_revision`（乐观并发）；支持改标题/目标、追加资料授权与能力绑定（按 ID 去重，输入内同批重复也去重）、改周期、追加成果引用；**v2 新增** `remove_material_document_ids` / `remove_capability_ids` / `rebind_capability_versions`（移除与重绑）。**范围实际变化且相位为 `active` 时自动退回 `draft`**（必须重新进入复核才能再跑），另一实例完全不受影响；每次成功追加 `update` 溯源。空更新返回原对象且**不推进 revision** |
| `SceneInstanceEnter` | 携带 `base_revision`；**先过运行前复核**（§4），不通过直接返回原因（不写盘）；通过后 `draft/active → active`、`entry_count+1`；返回 `{ ok, instance, scope_check }`（本次复核逐项结果，供界面显示） |
| `SceneInstancePause` | 携带 `base_revision`；仅 `active`；落 `pause` 溯源 |
| `SceneInstanceResume` | 携带 `base_revision`；仅 `paused`；**不恢复授权**；落 `resume` 溯源 |
| `SceneInstanceClose` | 携带 `base_revision`；任意非终态 → `closed`；清空目标与资料授权；幂等（同版本重放 `existing: true`）；落 `close` 溯源。**v2：存在 `running` 摘要时直接拒绝**（`ERR_SCENE_INSTANCE_RUNNING`，文案给出未结束的 `run_id`），避免「场景已关闭但运行还在跑」 |
| `SceneInstanceList` / `SceneInstanceGet` | 只读；`Get` 返回实例 + 最近 20 条运行摘要 |
| `SceneCapabilityCatalog` | 只读；返回与运行前复核**同一份装配**的能力目录（`capability_id` / `name` / `category` / `version` / `status` / `source_projects`）。刻意不含运行自身能力（`pi-deliberation-runtime` 不是可绑定能力） |
| `SceneRunSummaryList` | 只读；可按 `instance_id` 过滤，默认 50 条 |
| `SceneRunSummaryGet` | **v2 新增**：按 `summary_id` 读单条摘要 + 落盘的 `receipt_view`；缺失 → `ERR_SCENE_RUN_SUMMARY_NOT_FOUND`。这是重启后能打开回执的唯一入口 |
| `ScenePreviewDiscard` | **v2.4 新增**：「退出（不启动）」显式作废那张预览依据。入参 `preview_id`；主进程先核验归属（窗口 + 受信会话必须与签发时一致），通过才标 `discarded` 并返回 `{ ok, preview_id, discarded: true, instance_id, instance_revision }`。不存在/已过期 → `ERR_SCENE_PREVIEW_REQUIRED`；别的窗口或会话 → `ERR_SCENE_PREVIEW_MISMATCH`（**不消费、不作废**有效依据）。作废是**显式标记不是删除**（保留到 TTL 清理，便于把「已作废」与「不存在」区分成不同稳定码） |

运行相关（既有命令扩展，非新增）：

| 命令 | 边界 |
|---|---|
| `AgentRunStart` | 携带 `scene_instance_id` 时：实例不存在 → `ERR_SCENE_INSTANCE_NOT_FOUND`；`closed` → `ERR_SCENE_INSTANCE_CLOSED`；`paused` → `ERR_SCENE_INSTANCE_PHASE`（「已暂停，请先重开」）；`draft` → `ERR_SCENE_INSTANCE_PHASE`（「尚未进入」）；再跑一次运行前复核（§4），**再跑一次运行范围约束（§4.1）**，任一不通过即返回实际原因且**不创建运行**。**v2.3：之后必须核验预览依据**——`scene_preview_id` 缺失 → `ERR_SCENE_PREVIEW_REQUIRED`；依据不存在/过期 → `ERR_SCENE_PREVIEW_REQUIRED`；已作废 → `ERR_SCENE_PREVIEW_DISCARDED`；已消费 → `ERR_SCENE_PREVIEW_CONSUMED`；任一事实不符 → `ERR_SCENE_PREVIEW_MISMATCH`（按首个不符项给具体文案）。全部在 `broker.startRun` 之前完成。启动成功后：写 `running` 摘要（含四类分开的范围计数）+ 登记 `run_id → {window_id, instance_id, summary_id}` 台账。**v2.2：归属在 `broker.startRun` 之前就交给 Broker**（第二参 `sceneOwnership`），随运行记录保存，台账淘汰不影响归属。`scene_instance_id` 与 `scene_preview_id` 在进入 Broker 前被剥离，Broker/内核契约不变 |
| `AgentRunStatus` | 既有语义（按 `run_id` + 窗口）。**v2.1：带 `run_id` 且该 `run_id` 有场景归属时，必须声明实例身份且必须匹配**——`scene_instance_id` 缺失或与权威归属不符 → `ERR_SCENE_RUN_MISMATCH`「该运行属于另一个场景实例（运行归属不符或未声明归属），拒绝读取状态」。**结算后不释放归属**：摘要结算只把台账条目标记 `terminal`，终态仍按原实例核验（`A` 结算后 `B` 读不到 `A` 的终态，`A` 自己照常可读）。**v2.2：归属取证优先取 Broker 运行记录**，台账淘汰后仍可证实。无场景归属的运行（普通思辨 / W4 工作台）保持原语义 |
| `AgentRunCancel` | 同上核验；不符 → `ERR_SCENE_RUN_MISMATCH`「…拒绝终止」。**v2.1：省略 `run_id` 时先向 Broker 解析窗口当前运行（`getWindowRunId`）再核验归属**——不能靠「省略运行 ID」取消到别的实例的运行。取消是**请求**，终态以 Broker 实际回读为准；界面须区分「已请求取消」与「已确认终止」；摘要状态随结算更新，迟到结果不得覆盖 `cancelled`。**v2.2：归属取证与读取共用同一入口** |
| 工作台放弃 / 会话终止 | 与场景实例**互不授权**：工作台绑定台账只认已核验确认单的 `action_step_draft` 运行，场景实例台账只认 `scene_instance_id` 运行。同一窗口的另一个实例不能冒认归属或取消 |

**幂等与崩溃窗口**：摘要 `running` 落盘后若进程崩溃，冷重启把该条改判 `interrupted`（不重放启动、不恢复票据）；用户重新「进入」并启动会生成**新的** `run_id` 与新的摘要条目，旧条目保留为历史。

## 4. 运行前复核（P11 / P12 接缝）

`SceneInstanceEnter` 与 `AgentRunStart(scene_instance_id)` 各跑一次，逐项核对、任一项不通过即整体拒绝并返回**实际原因**（不是泛化失败）：

| 检查项 | 通过条件 | 失败码与文案口径 |
|---|---|---|
| 能力仍可用 | `capability_bindings[].capability_id` 在当前注册中心**已登记** | `ERR_SCENE_CAPABILITY_UNAVAILABLE`：能力「X」未在当前注册中心登记，无法进入（请移除或重新绑定该能力） |
| 能力未停用 | 该能力 `status !== 'disabled'` | `ERR_SCENE_CAPABILITY_DISABLED`：能力「X」已停用，无法进入（请在能力管理中恢复或移除绑定） |
| 能力版本未漂移 | 注册中心当前 `version` === 绑定时的 `capability_version` | `ERR_SCENE_CAPABILITY_VERSION_DRIFT`：能力「X」版本已从 A 变为 B，请重新确认绑定后再进入 |
| 资料来源仍可读 | `assertKnowledgeSourceLive(document_id, source_digest)` 通过（文档存在、`metadata.source_digest` 与正文 sha256 一致、与授权时摘要一致） | `ERR_KNOWLEDGE_SOURCE_UNAVAILABLE`：资料「ID」已不可用（来源文档已变更/已擦除），请重新授权资料后再进入 |

- 复核结果 `scope_check` 随命令返回：`{ checked_at, capabilities: [{ capability_id, capability_version, status: 'ok' }], materials: [{ document_id, status: 'ok' }] }`。界面必须显示这次复核通过了什么，而不是只说「进入成功」。
- **复核不等于授权**：复核只证明「引用的版本与资料此刻仍可用」，不产生任何外发许可。真正的外发仍由确认单 + 票据链负责（P11 的 GitHub 下载/评测安装/停用回滚归 2B；生活来源管理页、新连接器、ICS 日期修正归 2A）。
- **互不串用**：两个实例各自的 `material_authorizations` 与 `capability_bindings` 是独立集合。A 的资料授权不能被 B 使用（B 未授权该 `document_id` 即不在 B 的复核范围内，也不会出现在 B 的 `scope_check` 里）。

### 4.1 运行范围约束（v2 新增，`enforceRunScope`）

§4 只回答「实例自己声明的资料/能力此刻还可不可用」；**它不回答「这次运行实际要外发的东西是不是在这个实例的授权范围内」**——v1 的真实缺口就在这里：空权限实例 B 仍能把 A 授权文档派生的知识送给模型，并记 `completed`。

`AgentRunStart` 携带 `scene_instance_id` 时，在复核之后、`broker.startRun` 之前，主进程再跑一次 `electron/lib/scene/scene-run-scope.cjs` 的 `enforceRunScope({ bundle, store, instance, anchor, selectedIds, capabilityIds })`，纯读零写入：

| 检查 | 通过条件 | 失败码与文案口径 |
|---|---|---|
| 请求能力在绑定内 | `task_directive.capability_ids` ⊆ `instance.capability_bindings[].capability_id` | `ERR_SCENE_SCOPE_VIOLATION`：能力「X」不在这个场景的绑定范围内，拒绝启动（请先在场景里绑定该能力） |
| 锚点合法 | `anchor` 必填，且 `anchor.id ∈ selected_ids` | `ERR_SCENE_SCOPE_VIOLATION`：本次运行缺少锚点，拒绝启动 / 锚点不在本次外发集合内，拒绝启动 |
| 出处可证明 | 每个待外发对象都能解析出资料出处（对象存在且未 archived/erased） | `ERR_SCENE_SCOPE_VIOLATION`：对象「X」无法证明其资料出处（或已失效），拒绝启动 |
| 出处已授权 | 该对象的全部出处 `document_id` ⊆ `instance.material_authorizations[].document_id` | `ERR_SCENE_SCOPE_VIOLATION`：对象「X」的出处资料「DOC」不在这个场景的授权范围内，拒绝启动（请先在场景里授权该资料） |
| 绑定能力真执行 | 若请求含 `builtin.deterministic-filter`，**实际执行**过滤并把 `kept_ids` 作为最终外发集合 | 空集 → `ERR_SCENE_SCOPE_VIOLATION`：本次外发内容全部被绑定能力过滤（内容为空或含未完成标记），拒绝启动；锚点被滤 → 锚点被绑定能力过滤掉了，拒绝启动（请改选锚点） |

**出处追溯口径**（`collectObjectProvenance`）：`document` → 自身；`knowledge_unit` → `source_document_ids`（为空即不可证明）；`knowledge_collection` → 成员知识单元出处并集（任一不可解即整体不可证明）；`knowledge_practice` → 其 `knowledge_unit_id` 的出处；其他对象类型 → 不可证明。**派生知识的文档出处一并校验**，不只看知识单元自身是否 active。

- 通过后返回 `{ ok: true, effectiveSelectedIds, invokedCapabilityIds, filter }`；主进程若发现过滤后集合与请求集合不同，**用 `effectiveSelectedIds` 覆盖 `brokerInput.selected_ids`**，否则票据与摘要仍按未过滤集合说话。
- 摘要的 `invoked_capability_ids` 取自这里的 `invokedCapabilityIds`（宿主真实执行证据），与 `capability_ids`（请求）分开记。
- 失败一律发生在 `broker.startRun` 之前：**不创建运行、不写摘要、`runs_total` 不变**。

### 4.2 预览与启动同口径（v2.1 新增）

场景运行的外发承诺来自**预览**（`GetKnowledgeContextPackagePreview`），而实际外发由 `AgentRunStart` 的四元组（`expected_commitment` / `expected_projection_commitment` / `expected_generation` / `expected_delivered_ids`）核验。若两边集合口径不同，绑定能力一旦真剔除条目就会得到 `ERR_AGENT_PREVIEW_STALE`——这是 v2 的真实缺陷（反例：一条有效锚点 + 一条含 `TODO` 的非锚点，过滤后只剩锚点，启动失败且运行数不增）。

v2.1 的统一口径：

| 环节 | 输入 | 集合来源 | 承诺与集合的关系 |
|---|---|---|---|
| 预览 | `scene_instance_id` + `capability_ids` + `selected_ids` + `anchor` | 走 `enforceRunScope`，用 `effective_selected_ids` 编译上下文包与投影 | 承诺按**过滤后**集合签发 |
| 启动 | 同上四元组 + `task_directive.capability_ids` | 再跑一次 `enforceRunScope`（幂等、纯读），得同一 `effective_selected_ids` | 四元组与预览一致 → 通过；否则 `ERR_AGENT_PREVIEW_STALE`（真实范围变化，要求重新预览） |
| 摘要 | Broker `delivered_ids` + 宿主执行证据 | `delivered_knowledge_count = delivered_ids.length`、`invoked_capability_ids` = 真执行过的能力 | 与实际送达一致，不用配置数冒充 |
| 回执 | `record.receipt` | 结算时压成 13 键脱敏视图落盘 | 与摘要同一次结算，一一对应 |

- 预览返回体新增 `scene_scope`：`{ effective_selected_ids, invoked_capability_ids, filtered_out: [{ object_id, title, reason }] }`；无实例身份时为 `null`（普通思辨预览不变）。
- 界面必须显示「保留 N 条 / 剔除 M 条」及剔除原因（如 `unresolved_placeholder`），并用 `effective_selected_ids` 启动；锚点被剔除时明确提示「锚点被这个场景绑定的能力过滤掉了，本次未调用模型——请改选锚点」。
- 仍保留代次与承诺校验：配置、来源或过滤后范围**真实变化**时，旧预览承诺必然不符，界面要求重新预览确认，不静默放行。

**v2.2：桌面两段式确认（先看范围，再启动）**

| 步骤 | 界面动作 | 副作用 | 失败/变化处理 |
|---|---|---|---|
| 查看实际范围 | 点「查看实际范围」（`gp-scene-instance-preview`） | **零运行**（`runs_total` 不变）；只签发一次只读预览 | 锚点被剔除 → 面板提示并给「改选锚点」（`gp-scene-instance-anchor`，多候选时出现）；`projection.blocked_count > 0` → `ERR_AGENT_PROJECTION_BLOCKED`，不启动 |
| 预览面板 | `gp-scene-instance-scope-preview`：统计行「配置资料 N 份 · 请求 N 条 · 保留 N 条 · 剔除 N 条 · 预计送达 N 条 · 本次会调用 <能力>」，逐条列出剔除项与原因 | 无 | 剔除原因为 `unresolved_placeholder` → 「正文含未完成标记（TODO/待补/占位），不能外发」；`empty_or_too_short` → 「正文为空或过短，不能外发」 |
| 退出 | 「退出（不启动）」（`gp-scene-instance-preview-discard`） | 面板关闭，零运行 | — |
| 确认启动 | 点「确认启动」（`gp-scene-instance-start`，仅在预览存在且实例一致时可用） | 先**重算预览**并与快照比对（实例/锚点/`selection_commitment`/`projection_commitment`/`generation`/有效集/剔除数），一致才启动 | 不一致 → 刷新为最新预览并提示「范围在你查看之后发生了变化——已刷新为最新一次预览，请再确认一遍后启动（本次未创建运行）。」，**不启动** |

- 换实例或改选锚点会清空既有预览（旧快照不得用于新配置）。
- 启动后界面展示的是**已确认过的范围**：运行标识、状态、以及结算后的四类计数（配置 / 请求 / 实际送达 / 实际调用），与预览口径一致。

### 4.3 预览依据（v2.3 新增，v2.4 补退出作废，`scene-preview-ledger.cjs`）

§4.2 只保证「预览与启动算出来的集合一样」；它**不保证「这次启动用的是这张预览」**。v2.2 的真实缺口：预览是纯读模型，启动入口只核验四元组承诺——只要两份资料范围相同，用普通预览、用别的实例的预览、用改配置前的旧预览，都能通过承诺校验并创建运行（真机三条反例，运行数各 +1）。

v2.3 让预览成为**可核验的短期依据**：`GetKnowledgeContextPackagePreview` 带 `scene_instance_id` 时，主进程除了返回 `scene_scope`，还签发 `scene_preview: { preview_id, expires_at, instance_revision }`。

| 项 | 口径 |
|---|---|
| 依据 ID | `scp-` + sha256(规范化事实 + 签发时刻 + **单调序号**)[:32]。序号保证同一毫秒内重签发也得到不同 ID（否则新依据覆盖旧条目、旧 ID 反而继续可用） |
| 绑定事实（13 项） | `instance_id`、`instance_revision`、`window_id`、`session_id`、`purpose`、`anchor_type`、`anchor_id`、`selected_ids`、`capability_ids`、`selection_commitment`、`projection_commitment`、`generation`、`delivered_ids` |
| 有效期 | 10 分钟（`DEFAULT_TTL_MS`），过期即失效并从台账清理 |
| 一次性 | 核验通过后立即标记 `consumed`；同一张依据第二次启动 → `ERR_SCENE_PREVIEW_CONSUMED` |
| 可作废 | 同窗口同实例重新预览会把上一张未消费依据标 `discarded`（旧 ID → `ERR_SCENE_PREVIEW_DISCARDED`）；**v2.4：界面「退出（不启动）」经 `ScenePreviewDiscard` 由主进程核验归属后显式作废**（旧 ID 同样落到 `ERR_SCENE_PREVIEW_DISCARDED`）；**不符的误试不消费**（一次错试不烧掉有效依据） |
| 存储 | 纯内存 Map，不落盘、不进擦除闭包（它是 10 分钟的授权凭据，不是用户内容；冷重启后一律要求重新预览） |

启动端核验顺序（全部在 `broker.startRun` 之前，失败即零运行）：

| 情形 | 稳定码 | 文案口径 |
|---|---|---|
| 未带 `scene_preview_id` | `ERR_SCENE_PREVIEW_REQUIRED` | 场景运行必须先「查看实际范围」并确认启动（缺少主进程签发的预览依据） |
| 依据不存在或已过期 | `ERR_SCENE_PREVIEW_REQUIRED` | 本次启动需要一张由主进程签发的场景预览依据（请先「查看实际范围」） |
| 依据已作废 | `ERR_SCENE_PREVIEW_DISCARDED` | 这张预览已作废（已退出或已被替换），请重新「查看实际范围」 |
| 依据已消费 | `ERR_SCENE_PREVIEW_CONSUMED` | 这张预览已经用过了，一次预览只能授权一次启动 |
| 配置修订不符 | `ERR_SCENE_PREVIEW_MISMATCH` | 场景配置已更新（修订号 X → Y），这张预览不能授权本次启动（请重新「查看实际范围」后确认） |
| 实例不符 | `ERR_SCENE_PREVIEW_MISMATCH` | 这张预览属于另一个场景实例，… |
| 窗口/会话不符 | `ERR_SCENE_PREVIEW_MISMATCH` | 这张预览属于另一个窗口或会话，… |
| 承诺/代次不符 | `ERR_SCENE_PREVIEW_MISMATCH` | 外发范围已变化，… |
| 送达集合/请求能力不符 | `ERR_SCENE_PREVIEW_MISMATCH` | 实际送达集合已变化 / 请求能力已变化，… |

- **普通思辨预览不签发依据**：不带 `scene_instance_id` 时 `scene_preview` 为 `null`，普通思辨与 W4 工作台入口完全不受影响（它们没有场景实例可绑）。
- 界面把 `preview_id` 随确认启动下发（`agentRunStart({ ..., scene_preview_id })`）；换实例、改选锚点、改配置都会让旧依据失效，界面必须重新「查看实际范围」。

**退出路径（v2.4）**：点「退出（不启动）」时，界面必须在清空面板之前调用 `ScenePreviewDiscard`（带面板上那张 `preview_id`）。面板根节点暴露 `data-preview-id` 供界面与真机用例读取。作废失败不阻止关闭面板，但必须如实提示（`errorText(e, '作废预览依据失败')` + 「已退出这次范围预览——没有创建运行。」），绝不静默吞掉。

| 退出时的依据状态 | 主进程结果 | 界面文案 |
|---|---|---|
| 依据有效且归属相符 | 标 `discarded`，返回 `discarded: true` | 已退出这次范围预览——没有创建运行（这张预览依据已作废，不能再用它启动）。 |
| 依据不存在/已过期 | `ERR_SCENE_PREVIEW_REQUIRED` | 同上退出提示 + 「作废预览依据失败：…」 |
| 别的窗口或会话 | `ERR_SCENE_PREVIEW_MISMATCH`（不消费、不作废） | 同上退出提示 + 「作废预览依据失败：…」 |

**「退出」与「重新预览」在依据状态上等价**：两条路径都让旧 ID 落到 `ERR_SCENE_PREVIEW_DISCARDED`。因此用户退出后在签发任何新预览之前提交原依据，必须是稳定码 + 零运行（真机 S5j 用例覆盖这条链路）。


## 5. 升级读取 / 导出导入 / 撤销与擦除

- **升级读取**：信封 `schema_version` 分支；v1 内新增可选字段向后兼容（旧键缺失给默认值），跨版本拒读并提示迁移。缺 `run_summaries` 键按 `[]` 读入。
- **导出导入**：场景实例**不进** portable 导出（同 drafts / workbench-sessions 口径——它是配置与观察面，不是用户事实）。实例引用的正式成果（行动/复盘/知识）本就是正式对象，随既有导出；关闭实例不删除这些对象。
- **撤销**：来源资料被擦除或能力停用后，`SceneInstanceGet/List` 对失效引用返回实际状态，界面沿用「出处失效 / 请重新授权」提示收敛；已结算的运行摘要保留（它记录的是历史事实：那次运行用了什么范围）。
- **擦除**：`scene-instances.json` 纳入 **drafts_and_temp 同类闭包**（新增分区项 `scene_instances`）：
  1. 引用收集 `instanceReferences` 覆盖 `material_authorizations[].document_id` 与 `outcome_refs` 三类 ID（`capability_id` 是配置引用、不是用户内容，不参与归属）。
  2. 归属扫描覆盖**全部在盘实例**（无 TTL，不存在「过期不算」的豁免）。
  3. 规划：`global` → 整文件清空；`subset` → 按引用归属过滤，得 `planned_ids`。
  4. 执行：删实例**连带删除其全部运行摘要**（`deleted_summary_ids` 一并回报），并对账 `planned_ids` 全部 accounted，未收敛 → `ERR_ERASURE_DRAFTS_DRIFT` 进入 recovery。
  5. 结果字段 `scene_instances: { mode, file_present_at_plan, planned_ids, deleted_ids, already_absent_ids, unattributed_left, deleted_summary_ids }`，缺席为 `null`（旧回执兼容）。
- **`target_kinds`** 登记 `scene_instance`（与 `workbench_session` 并列），供擦除请求按类型选择。

## 6. 与既有边界的关系

- **W4 工作台链照旧**：`workbench-sessions.json` 与 `scene-instances.json` 是两个文件、两套命令、两套台账；`AgentRunStart` 同时携带两个 ID 时不互认（各自独立校验，各自独立登记归属）。
- **场景运行（M5）照旧**：`SceneStart` / `SceneStatus` / `SceneDecide` / `SceneCancel` / `SceneExit` 及 OpenMAIC 学习室、世界舱链路不变；本片的 `scene_run` 摘要只是把「这次运行属于哪个长期实例、实际状态、用了什么范围」记下来。
- **M4E 原型保留**：场景页在加入实例列表/详情后，M4E 静态原型仍可达（原型是演示固定脚本，实例页是真实长期场景），回归 `verify-m4e-scene-electron` 必须继续通过。
- **Agent runs 内存 Map 不动**：Broker 的 `runs` / `windowRuns` 仍是内存态；本片只把**终态摘要**写进 `scene-instances.json`，并通过 `onRunFinished` 回调结算（回调异常一律吞掉，观测面绝不反向影响运行终态与回执）。
- **M7 跨场景委托**归第 4 段；本片不做跨实例共享、不做实例间委托、不做自动周期触发。
