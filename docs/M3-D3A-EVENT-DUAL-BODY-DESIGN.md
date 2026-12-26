# M3·D3a 事件三层双体设计 v0.2.1（三层架构已复签，本版为编码前规范收口）

- 状态：**v0.2 三层架构/五片顺序/消费方迁移方向已复签通过**；v0.2.1 按复签意见做 8 项规范收口（短差异表见 §15），本版后**直接开 D3a-0**，不再重写整体架构。
- 承接：D2-0…D2-6 已完成（HEAD=d4c459e）。上游冻结依据：《HUMAN-KERNEL-SPEC》§十、Decision 0008（不用普通哈希做内容凭证）、M3-PLAN §3 D3a（Q4）。
- 一句话原则：**永久信封只证明"发生过"，关联体说明"发生在谁/什么上"，内容体说明"具体发生了什么"；代码里不得存在任何开放字段或特殊事件，把后两类信息悄悄塞回永久信封。**
- 本片只做结构与迁移；真正擦除、备份传播、擦除回执、解封 hardDelete 都是 D3b。

---

## 0. 现状证据与全仓消费方审计（读码确认，2026-09-09）

### 0.1 写入侧现状
1. `LedgerEventSchema`（events.ts）把 `payload` 作为必填内联字段；成长域 created=`{object:完整对象}`、updated=`{before,after,changed_fields}`、proposed 带完整 proposal，仍在复制全文。
2. 对话/轮次/情境事件（9A/9B）已是纯元数据；治理/迁移/擦除请求事件是结构化值（RequestErasure 事件已无 reason）。
3. D2 已把旧事件拆成 live（无 payload）+ staging `events-archive.json`（旧 payload+body_sha256），但 D2-5 只把 live 落正式库，**archive 无正式归宿**，D3a 收口。
4. 磁盘事件不带 seq（内存分配，物理数组序即顺序）；三个后端：JsonFileStorage、MemoryStorage、apps/web browser-storage/mp-storage（localStorage）。

### 0.2 事件 payload 的**全部**消费方（全仓扫描，逐一定迁移方式；不只 rebuildProposals）

| # | 消费方 | 现在读什么 | D3a 后的迁移方式 |
|---|---|---|---|
| C1 | `kernel.ts rebuildProposals`（85–121） | proposed 事件 payload.proposal 重建提案；confirmed/rejected/deferred 的 payload.proposal_id/review_after 推状态 | **改为读权威 ProposalRecord（§7）**，业务状态不再依赖可擦正文；body 被擦不影响提案当前态、不报错、不复活候选 |
| C2 | 三后端幂等指纹兜底（json-file-storage:385、memory-storage:86、browser-storage:222） | `checksumOf({object_id,payload})` | 改算 `{link投影, body内容}` 指纹；**含正文的幂等指纹登记进 D3b 擦除闭包**（擦正文时同步处理，不能永久留内容哈希） |
| C3 | `apps/web ObjectHistory.tsx`（92–129） | changed_fields（字段名）+ reason（用户自由文本） | changed_fields 字段名经 Registry 白名单留最小信封；reason 走 body，擦后 UI 显示"内容已擦除" |
| C4 | **`electron/main.cjs authorizeConversationSend`（162–179）** | 倒序扫 governance 事件 payload（governance_kind/decision/provider/expires_at/revoked_at/data_categories）做云端授权判定 | **改读治理记录当前态投影**（data_consent/memory_policy/exit_choice 落为权威 GovernanceRecord，D3a-1 建投影）；事件只作审计，授权判定不再重放事件正文 |
| C5 | `electron/lib/migration/legacy-convert.cjs`（133–151） | 旧 payload 拆 live/archive、算 body_sha | 迁移器改为输出三层结构（§8） |
| C6 | `apps/web AppearancePanel.tsx:646` | 重置时 removeItem('gp:event-ledger') | 重置清单补 gp:event-erasable、gp:tx-journal、gp:proposals |
| C7 | mp-storage.ts（137 起） | 只读事件账本 | 同一 WAL 恢复与三层读取语义 |
| C8 | 全部 `__tests__` 对 payload 的断言 | 内联 payload | 按三层断言重写（测试随对应纵切改） |

> apps/web/services 下 CandidateEnvelope 的 `env.payload` 是**渲染层 AI 候选信封**，与账本事件无关，不在本片（8B 后置）。

### 0.3 v0.1 被否掉的四个实现级矛盾（本版如何解决，索引）
- 信封仍永久保留 object_id/proposal_id/idempotency_key 等身份关系 → **三层拆分**（§2）。
- web 多键 setItem 后 catch 回滚 ≠ 崩溃原子 → **localStorage WAL**（§5.3）。
- body_redacted 无 body 却又要带字段、且信封强制 object_id → **独立墓碑审计结构**（§9），擦后事件总数 **+1**。
- body_id 被称为"删除凭证" → **定位符/墓碑凭证/HMAC 三层分离**（§4.3）。

## 1. 目标与非目标

### 目标
1. 每条事件物理拆为三层：**永久最小信封 + 可擦关联体 + 可擦内容体**；擦除后能证明"某时发生过一类事件"，但不能再证明它属于哪条健康记录、哪次反思或哪个目标。
2. 新事件原生三层；两类历史明文（D2 archive、D3a 前内联事件）受控物理迁移、可重入幂等，且有明确的**不可变性生效边界**。
3. 业务当前态（提案、授权）不再以可擦事件正文为唯一来源。
4. 预埋正文/关联擦除 storage primitive（D3b 才触发）；导出分便携/完整审计两档。
5. 三后端语义对齐；顺序、幂等、generation、事务语义不回退。

### 非目标
不执行真正擦除/备份传播/擦除回执，**hardDelete 继续 BLOCKED**；不做 UI 与公共 IPC；不实装 HMAC 密钥（只定算法位，D3b 用 safeStorage/成熟加密）；不靠事件重放重建对象当前态；不做正文静态加密（留口）。

## 2. 三层记录结构

### 2.1 MinimalEventEnvelope（永久、append-only、擦除后仍保留的最小审计骨架）

```ts
MinimalEventEnvelope {
  event_id: uuid
  ledger_seq: number              // 稳定序列号（meta 分配，磁盘物理序一致）
  event_type_family:              // 粗粒度、不指向具体人生内容的事件族
    'lifecycle'|'candidate'|'conversation'|'context'|'governance'
    |'migration'|'export'|'audit'
  event_type_envelope_safe: string|null  // 仅 Registry 论证为不泄露人生内容的精确类型可留（封闭枚举，见 §3）
  occurred_at: ISO8601
  actor_class: 'user'|'ai'|'system'      // 角色类，非身份（封闭枚举）
  source_class: SourceClassEnum          // 来源**类**，封闭枚举（非任意 string）
  envelope_schema_version: 2
  has_link_body: boolean
  has_content_body: boolean
  audit_token: uuid                // 每事件随机、无语义，供墓碑/对账引用
}
```

硬约束：
- **不含** object_id/object_type/proposal_id/thread_id/turn_id/idempotency_key/subject_ref/scope_ref/erasure_request_ref 等任何可定位到具体人生内容的引用——它们全部进可擦关联体。
- 不含正文、不含正文哈希、不含 changed_fields 的值。
- `event_type_envelope_safe` 默认 null；只有 Registry 逐类型论证"精确类型本身不暴露人生内容"才填（白名单：exported/imported、migration 阶段流转、body_redacted 等系统/审计类；created/updated/proposed/governance 等精确类型**不**进信封）。
- 创建后**永不可修改**（不可变性生效边界见 §8.4）；擦除不改信封、只追加审计事件。

### 2.2 EventLinkBody（可擦关联体：把事件重新关联到人生内容的全部结构化关系）

**按事件族建立严格判别联合（.strict()），删除 v0.2 的通用 extra_refs 开放字段**——开放 Record 会成为任意结构化信息回流永久层的后门：

```ts
EventLinkBody =
  | LifecycleEventLink      // object_id/object_type（object_type 为封闭 ObjectType 枚举）
  | ProposalEventLink       // proposal_id/object_id
  | ConversationEventLink   // thread_id/turn_id/message 关系（受约束标识符）
  | ContextEventLink        // scope_ref（ScopeKind 枚举 + id）/subject_ref（受约束标识符）
  | GovernanceEventLink     // subject_ref/scope_ref/decision 关系/erasure_request_ref
  | MigrationEventLink      // migration_id（受约束标识符）
  | RedactionEventLink      // 目标 body_id/erasure_request_ref/credential_alg（§9）
```

每一支：
- `.strict()`，字段集合与格式固定，**不允许未知键、不允许任意 string**：object_type 用 ObjectType 枚举；scope_ref 用 `ScopeKind 枚举 + ':' + 受限 id` 的受约束标识符；source_class、精确事件类型、scope 类型全部封闭枚举；id 类字段必须匹配既有标识符格式（UUID/turn_id 规则）。
- 公共基类字段：`event_id`（回指信封）、`link_status: 'present'|'redacted'`、`redacted_at`（present 显式 null）；原始 idempotency_key 副本放对应 present 支内（权威幂等台账仍在 meta）。**redacted 支只保留 link_kind/link_status/event_id/event_type/redacted_at/随机 tombstone_token，不得保留 object_id/proposal_id/thread_id/turn_id/subject_ref/scope_ref/idempotency_key/erasure_request_ref/provider/model（hardening P0-2）**；redaction 事件对 ErasureRequest 的引用放 RedactionEventLink present 支。
- 关联体被擦后：`getEventsByObject(id)` 不再能匹配到该事件（关系断裂是刻意设计）；只剩最小信封可遍历。
- **结构化值同样可能敏感**（数据授权类别、scope_ref、健康/社交领域 object_type、classification_reason、决策对象 ID、文件名等），是否进关联体/内容体由 Registry 逐字段判定，不做"看起来是枚举就安全"的猜测；需要永久保留 object_type 的，必须在 Registry 逐类型论证，默认全部可擦。
- **Registry 不只负责分类**：读取旧数据、加载正式文件时，必须按事件类型重新校验 envelope/link/body 三者组合是否合法（族与判别支匹配、has_link_body/has_content_body 与实际记录一致），组合不符按损坏/隔离处理。

### 2.3 EventBody（可擦内容体：人话语与自由文本）

```ts
EventBody {
  body_id: string                // 随机定位符（新事件 uuidv4；历史迁移 uuidv5 确定性派生，§8）
  event_id: uuid
  body_kind: 'snapshot'|'delta'|'proposal'|'legacy_inline'  // 真实记录四值；'none' 仅 Registry 内部分派信号，不落盘（hardening P0-2）
  payload: Record<string,unknown>|null   // redacted 后为 null
  body_status: 'present'|'redacted'
  content_sha256: 'sha256:<64hex>'|null  // 仅损坏发现/迁移一致性，与正文同生共死、擦即删
  source_schema_version: string
  created_at: ISO8601
  redacted_at: ISO8601|null
}
```

- 无内容体时直接不产生 EventBody 记录（body=null，has_content_body=false）；'none' 只作 Registry 内部分派信号，不允许出现在真实 EventBody（hardening P0-2）。
- 内容体与关联体同属"可擦层"，物理上放在**同一个可变伴随文件**（§4.1），擦除一个对象时其全部 link/body 在同一事务内墓碑化。

## 3. 穷尽式 EventRegistry（取代 v0.1 的 classifyEventBody）

集中登记处 `event-registry.ts`，**每一种** EventType 必须显式注册以下七项，缺一即构建期失败；未知 event_type 或 payload 出现 schema 外字段一律 **fail-closed**（z.strict + Registry 查找抛错，不靠扫描字符串）：

```ts
EventRegistryEntry {
  event_type
  family                        // 进最小信封的粗族
  envelopeSafeType: boolean     // 精确类型能否进最小信封（默认 false，需论证）
  envelopeSchema                // 进最小信封的字段（白名单，封闭）
  linkSchema                    // 进关联体的字段（白名单，封闭）
  bodySchema                    // 进内容体的字段（封闭）；none 则无 body
  envelopeProjection / linkProjection / bodyProjection  // 从旧 payload 三分投影的纯函数
  retention_policy              // 信封永久 / 关联可擦 / 内容可擦 / 保留期限
  sensitivity_policy            // 主进程敏感度下限规则（与 governance effective_sensitivity 同口径，只能升）
}
```

登记原则（评审第一、三条落地）：
- **治理事件不是整包进信封**：governance 判别联合逐字段投影——族='governance' 进信封；decision/provider/期限/data_categories/scope_ref/subject_ref 等进关联体；任何未来出现的自由文本进内容体。授权运行时改读治理对象当前态（C4）。
- 对话/迁移/导出计数类：族 + envelopeSafeType 按表论证；thread_id/turn_id/message 关系进关联体。
- changed_fields：仅**字段名数组**可经白名单进最小信封；before/after 的值进内容体。
- 文件名、classification_reason 等"看起来结构化但可能含用户状态"的字段：默认进关联体，逐类型论证后才可升级。
- 新增事件类型不登记 → 单测"Registry 完备性"失败。

## 4. 文件端存储布局、事务与凭证分层

### 4.1 物理布局（桌面与 Web 不强求物理一致，语义三端一致）

**文件端：关联体与内容体分两个文件**（v0.2.1 裁决，否决 v0.2 合并方案）：
```
raw-materials.json      对象当前态（不变）
proposals.json          【新增】权威 ProposalRecord 桶（§7）
event-ledger.json       只存 MinimalEventEnvelope[]（append-only，ledger_format_version=2）
event-links.json        可擦关联体 {version:2,data:Record<event_id, EventLinkBody 判别联合>}
event-bodies.json       可擦内容体 {version:2,data:Record<body_id, EventBody>}
storage-meta.json       generation/seq/idem + dual_body_activation_generation（§8.4）
view-cache.json / reminder-state.json（不变）
```
分文件理由（复签确认）：Link 与 Body 敏感度/保留期限/擦除策略不同；合并会让每次追加或擦一个 body 都重写含全部历史正文的大文件（写放大、tmp/恢复文件反复复制全部敏感正文）；D3b 要对 Body 独立加密、密钥轮换与密码学擦除；D1 多文件事务已具备，无需为少一个文件牺牲隔离。

**Web 端**：可合并为单键 `gp:event-erasable`（内部仍分 links/bodies 两张表），以减少 localStorage 多键撕裂面（配合 §5.3 WAL）。
- 一个领域命令的信封/关联/内容体在**同一个事务**内提交（文件端=同一 FileTransaction 三桶齐落；web=同一 WAL 事务）：要么全落要么全不落；提交前按 Registry 校验信封↔关联↔内容组合合法、引用无悬空。
- event-ledger 保持 append-only；event-links/event-bodies（web 的 event-erasable）**允许改写**（墓碑化是合法操作）。
- 启动校验：信封 has_link_body=true 但 links 缺记录、或 has_content_body=true 但 bodies 缺记录且非 redacted → ERR_STORAGE_CORRUPT（悬空=损坏；redacted 墓碑=合法，二者严格区分）。

### 4.2 幂等指纹与"擦除后防复活"语义（v0.2.1 冻结重试语义，D3a 定接口、D3b 真实替换）
指纹输入改为 Registry 投影后的 `{link投影, body内容}`（不再读内联 payload）；幂等台账仍只存命令+指纹+回执、不存原文（D2-6 不变）。**含被擦正文的幂等记录不能简单删除**——否则旧客户端拿原 idempotency_key 重试会再次创建已擦正文：
- 擦除时把原幂等记录**替换为 erased-command tombstone**：只保留随机/HMAC 命令凭证、命令类型、擦除状态，**不再保留正文指纹**；
- 同一旧键再次到达 → 返回稳定结果 `ERR_CONTENT_ERASED`：不重新执行命令、不从旧回执恢复任何内容、不重新创建对象；
- D3a 固定 tombstone 记录结构与错误码、存储层判定接口；D3b 实现真实替换与全闭包联动（含正文指纹的幂等记录列入 D3b 擦除闭包）。

### 4.3 凭证分层（修正 v0.1"body_id 即删除凭证"的错误措辞）
- `body_id`：**随机定位符**，任何能读伴随层的人都可见，不秘密、不是授权/删除/防篡改凭证；历史迁移用 uuidv5 仅为重入幂等，固定 namespace（沿用 D2-5 V5_NS）与输入规范 `migration_id:legacy_event_id`，它仍是定位符。
- `erasure_tombstone_token`：擦除发生时新生成的**随机非内容凭证**，写进 body_redacted 审计信封（§9），不反推正文。
- `credential_alg/credential_value`：D3b 才实现的密钥化验证（HMAC-SHA256，safeStorage 保管密钥，成熟运行时加密）；D3a 只留字段位与 'pending' 算法标记。
- 删除权限由主进程权限检查 + ErasureRequest 状态 + 真实覆盖验证决定，与上述标识无关。

## 5. 内存端与 Web 端

### 5.1 MemoryStorage
内存 Map 分别持 envelopes/links/bodies，同一同步调用内原子（无并发问题）；接口与文件端一致。

### 5.2 Web localStorage 键
- `gp:event-ledger`（只信封）、`gp:event-erasable`（links+bodies 两张表的单键合并）、`gp:proposals`（§7）、`gp:tx-journal`（WAL，下条）。

### 5.3 Web 崩溃原子：持久化 WAL（评审第四条，选方案一）
localStorage 单次 setItem 自身原子，但多键顺序写在崩溃/断电/杀进程时会撕裂。catch 回滚不构成崩溃原子性，因此引入写前日志：
```
1. 配额预检 + 事务大小上限校验后，先写 gp:tx-journal =
   {state:'prepared', tx_id, after:{键:完整新值}, at}（单键原子）
2. 逐个把 after 中各键完整覆盖写入（full-value overwrite，非增量 patch）
3. 全部成功后写 state:'committed' 并清除 journal
启动恢复：
- journal=prepared → 按 after 幂等重放到收敛（完整值覆盖，重复执行结果相同）→ 立即清除 journal
- journal=committed/无 journal → 正常启动
- journal 写入即失败（含配额）→ 业务键一个都没动，等价事务未开始
```
**WAL 自身也是敏感正文副本（v0.2.1 补强）**，必须：
- 纳入擦除覆盖矩阵与统一重置清单；**恢复成功后立即清除**；不进普通导出与备份、不写日志；
- 设事务大小上限，写 journal 前做 localStorage 配额预检；完整 after-image 接近双倍占用，超容量时**明确失败并保留旧状态**，不得降级为无 WAL 写入；
- journal 损坏一律 fail-closed，不猜测覆盖业务键；存在 prepared journal 时，普通业务读取必须先完成恢复，禁止读到半态；
- AppearancePanel 重置**不能先删 journal**（可能把半事务固化），必须走统一 reset 协调器（先收敛/判废 journal 再清业务键，C6 同步修正）。
- 能力边界如实写明：localStorage 无 fsync，WAL 提供键级崩溃收敛（要么旧值、要么按 journal 收敛到新值，永不半态），不等同文件端 fsync 级耐久；测试在每个 setItem 之间注入"杀进程"（重载）逐点验证。mp-storage 走同一 WAL 与恢复。

## 6. 读取端口分层（v0.2.1 收紧：不存在 renderer 可自由调用的通用正文 API）

正文/关联读取**不是**通用 Kernel API，按调用方分四个端口：
- **EventQueryPort（默认，所有方可用）**：`getAllEvents()` 只返回最小信封；`getEventsByObject(id)` 经关联体匹配（关联被擦后不再匹配）。
- **ObjectHistoryService**：用户主动进入某对象历史页面时，按**具体对象**读取该对象的关联/正文（C3 ObjectHistory 走此端口，擦后显示"内容已擦除"），不提供"按 body_id 任意取正文"。
- **ExportService**：仅显式 full_audit 授权后读取内容体（§10）。
- **Migration/Erasure 内部端口**：仅主进程内部（迁移器、redaction primitive），不进 preload 白名单。

约束：
- Context Compiler、AI 上下文、普通搜索**没有 EventBody 读取依赖**；默认业务投影只用最小信封+必要关联。
- 对 preload/IPC 做**静态守卫测试**：不存在通用"按 body_id 读正文"或 redaction 的白名单通道；新增读取端口必须在 Registry 与本章节登记。
- 读取返回语义区分三种状态：present（带内容）、redacted（墓碑、无内容）、none（本无正文）；调用方不得把 redacted 当损坏。

## 7. 业务当前态去正文依赖（评审第六条）

### 7.1 Proposal 权威化（v0.2.1 有条件通过，约束如下）
- 新增 `ProposalRecord` 权威桶（文件 proposals.json / web gp:proposals）：propose 时创建记录，confirm/reject/defer 领域命令在**同一事务**内更新其当前状态（含 review_after）；proposed/confirmed/…事件退为纯审计（三层结构）。
- **它是唯一的"候选当前态"权威，事件仅为历史审计**；数据域归属 **Workspace/Candidate 域**，不混入 GrowthDomainObject（domains.ts 分区与导出分区同步体现）。
- **状态机完整**：pending → confirmed / rejected / deferred；deferred 到期可重回 pending（getDueDeferredProposals 语义不变）；每态迁移条件与既有裁决语义一致并有测试。
- **覆盖责任明确**：ProposalRecord 纳入导出（便携档含当前态）、备份、D2/D3a 迁移与 D3b 擦除覆盖矩阵；重置清单含 gp:proposals。
- **8B 衔接**：8B CandidateEnvelope 文件权威化时走**正式迁移**把 proposals.json 并入统一候选存储，迁移前不允许 ProposalRecord 与 CandidateEnvelope 双写同一候选。
- ProposalRecord 若保存完整候选内容，EventBody 中的 proposal 快照只是**历史副本**，D3b 擦除闭包必须同时覆盖两者（§9.3）。
- `rebuildProposals` 改为从权威桶加载；事件内容体即使被擦：不报错、不阻断启动、不复活已裁决候选、不当数据损坏；历史正文缺失只意味着"该提案的历史细节不可读"，当前状态仍准确。

### 7.2 治理授权权威化（C4）
- RecordGovernanceDecision 已建治理对象；D3a-1 补 data_consent/memory_policy/exit_choice 的**当前态投影**（含有效期/撤销），main.cjs 授权判定改读投影；事件只留审计。撤销/过期判定逻辑不变，数据来源换权威对象。

### 7.3 其余消费方按 §0.2 表迁移；D3a-0 交付时该表转为代码检查清单，逐项有测试。

## 8. 历史受控物理迁移与"不可变性生效边界"（评审第七条）

### 8.1 ledger_format_version 与激活代
- event-ledger 文件头新增 `ledger_format_version`：1=内联旧形态，2=三层双体；storage-meta 记 `dual_body_activation_generation`（激活时 generation）与 `dual_body_activated_at`。
- **激活之前的旧记录不称为最终 MinimalEventEnvelope**，不承诺不可变；激活之后产生的正式信封永不可修改。

### 8.2 D2 archive 三层落位（接 staging）
`materializeLegacyEventThreeLayers({finalDir, stagingStore, migrationId})`：
1. archive 按 legacy_event_id 匹配 D2 live 信封；
2. 在**隔离迁移区**把每条旧记录一次性投影为 最小信封 + 关联体 + 内容体（body_kind='legacy_inline'，body_id=uuidv5(`migration_id:legacy_event_id`)，content_sha256 与 D2 body_sha256 对账）；
3. **计数由 Registry 分别计算，不使用"has_payload 数=body 数=link 数"的统一公式**（v0.2.1 修正：历史事件有的只有结构化关系、有的只有安全系统元数据、有的才有正文、也可能既无 link 也无 content）：
   - `expected_envelope_count / expected_link_count / expected_content_body_count`（Registry 按每条旧事件投影结果累加）
   - 对 `actual_*` 计数、`quarantined_count / blocking_count`；
   - 坏事件若影响**账本顺序、对象关系或授权状态**，阻断 activation；只有明确标为非关键、并经用户接受的隔离项才允许"带隔离激活"（沿用 D2 准入分级 blocking/user-accepted/non-blocking）。
4. provenance 三要素（source_schema_version/迁移时间/校验结果）进独立 MigrationProvenanceRecord（不污染对象）。

### 8.3 内联旧形态拆分（D1/D2 自用期文件库、web 旧库）
`splitInlineToThreeLayers(store)`：Registry 三分投影、可重入（已拆跳过）、坏记录进隔离区不强拆；web 版在 WAL 保护下执行。

### 8.4 激活方式：迁移维护态 + 受控重启（不在业务运行中原地补信封）
与 D2 cutover 同一纪律：进入 migration maintenance（停业务写）→ 隔离区完成全部转换与校验 → 一次性替换为 format v2 账本与伴随层、写入 activation 代 → **受控重启** → 新会话验证三层一致后才恢复业务写。已正式落位但缺伴随层的库，进入维护态整份升级，不在正常运行中逐条给"信封"补字段。

### 8.5 旧明文移除
备份同步升级为三层结构并可回读校验后，staging archive/inline 旧明文才独立步骤移除（不与转换同一步删）；legacy localStorage 旧 gp:event-ledger 仍服从 D2 只读保留纪律（after_d3b_user_confirmed）。

## 9. 擦除 Storage Primitive 与墓碑审计（评审第五、十条）

### 9.1 body_redacted 不拥有第二套信封（v0.2.1 统一：所有事件只有一种 MinimalEventEnvelope）
- 信封固定字段不变：`event_type_family='audit'`、`event_type_envelope_safe='body_redacted'`；**occurred_at 即 redacted_at**；**信封自身 audit_token 即本次审计的随机非内容凭证**——不再给信封加 subject_kind/subject_token/redacted_at/credential_alg_version 等特殊字段。
- 目标 body_id、ErasureRequest 引用、算法细节放进该 redaction 事件自己的 **RedactionEventLink**（可擦关联体的一支，§2.2），不进永久信封。
- D3b 才生成的不可反推 HMAC/覆盖凭证进入**独立 ErasureReceipt 治理记录**，不再继续扩张永久信封。
- **erasure_request_ref 不进永久信封**；原最小信封内容与相对顺序一字不动；**追加 body_redacted 后账本总数 +1**（修正 v0.1"数量不变"的错误表述）。

### 9.2 redactEventBody / redactEventLink（仅 storage primitive）
- 在一个事务内：目标内容体 payload/content_sha256 清空置 redacted 墓碑；需要时关联体同步墓碑化；追加一条 body_redacted 审计信封。
- 重复擦除幂等（已 redacted 返回 existing，不重复追加审计事件）。
- D3a 边界：**不进 renderer/preload/公共 IPC、不被 ErasureRequest 自动调用、不签发擦除回执、不解封 hardDelete**；命名与文档明确为 storage primitive，不代表全域擦除完成。只通过脚本/单测调用。

### 9.3 快照闭包（评审第二条对 Q2 的条件）
created 允许保留**完整对象快照**内容体（不逐字段挑人话，避免漏），但构成明确"对象→其全部 snapshot/delta/proposal 内容体与关联体"的**反向索引擦除闭包**：擦对象时，正式对象、全部历史 EventBody/LinkBody、导出、备份、隔离区、相关幂等指纹在 D3b 同一擦除范围；快照内容体默认不被 Context Compiler/AI/普通搜索读取。D3a 建反向索引与闭包清单（机制），D3b 执行。

## 10. 导出 / 导入（评审第九条，分两档）

- schema_version 升 **4**（导出格式版本与内部 Schema 版本分开管理）：
  - **portable_export（默认）**：growth/workspace/governance 当前态 + 最小信封 + 关联体（关系、无人话语）+ 权威 ProposalRecord；**默认不含事件内容体**（避免把对象当前态已有的敏感正文整份再导一遍）。
  - **full_audit_export（显式选择）**：才包含 present 内容体；必须敏感提示、优先加密；redacted 内容体**永远只导出墓碑**，不得从备份或旧 archive 补回正文。
- 导入：v4 对偶；v1/v2/v3（内联事件）导入时在隔离区走 §8.3 三分投影再落库；按稳定 ID 幂等、无副本；导出标 source_schema_version，不把迁移数据伪装成原生三层。

## 11. 纵切计划（按评审调整为五片，一片一验收，不合 master）

- **D3a-0｜Registry 与三层 Schema（零行为变更的内核骨架）**
  event-registry.ts 穷尽登记（七项、fail-closed）；MinimalEnvelope/LinkBody 判别联合/Body schema（**无开放字段**）；三分投影纯函数与完备性测试；§0.2 消费方审计转为代码清单（本片尾交付"每个消费方怎么迁"的跟踪表，可静态扫描验证）。
  **D3a-0 出口标准（v0.2.1 附加，逐项有测试）**：
  1. 所有 EventType 都有严格判别 Registry 登记，无遗漏；
  2. 无 extra_refs 或任何其他开放关联字段（.strict()，未知键拒绝）；
  3. 所有正式信封都过同一个 MinimalEventEnvelope Schema，body_redacted 无第二套特殊信封；
  4. payload 消费方清单可由静态扫描验证（C1–C8 逐项有去向）；
  5. renderer/preload 不存在 EventBody 通用读取通道与 redaction 通道（静态守卫）；
  6. source_class、精确事件类型、scope 类型、object_type 均为封闭枚举/受约束标识符；
  7. ProposalRecord 的数据域（Workspace/Candidate）、状态机、擦除覆盖与 8B 迁移责任在代码与文档中明确；
  8. tsc/vitest 不回归，Registry 完备性与未知类型/字段拒绝测试通过。
- **D3a-1｜文件端三层原子事务 + 业务态去正文依赖**
  event-ledger v2 + event-links + event-bodies + proposals 桶；FileTransaction 信封/关联/内容同事务；ProposalRecord 权威化与 rebuildProposals 改造；治理当前态投影与 main.cjs 授权改源；对象历史读取改走 ObjectHistoryService 端口；erased-command tombstone 接口与 ERR_CONTENT_ERASED 错误码落位（只固定接口）。验收：杀进程无半层、悬空即损坏、提案 body 被擦仍可启动且状态正确、授权判定不读事件正文、旧幂等键重试命中 tombstone 稳定错误。
- **D3a-2｜Web WAL、内存端、导出导入**
  gp:tx-journal WAL（含配额预检/大小上限/损坏 fail-closed/恢复前阻塞业务读/恢复后即清）与逐键崩溃收敛测试；mp-storage/memory 对齐；统一 reset 协调器（不先删 journal）；portable/full_audit 两档导出；v1–v4 导入兼容与三分投影；往返一致。
- **D3a-3｜两类历史物理迁移 + 激活边界**
  archive 三层落位（并入 D2-5 落位事务 + 已落位库维护态补跑）；inline 拆分；ledger_format_version/activation 代；维护态+受控重启；provenance；扩展 D2-6 全矩阵（archive 全量有三层、哈希对账、重跑不增、坏数据阻断、旧明文移除校验）。
- **D3a-4｜Redaction primitive 与墓碑审计**
  redactEventBody/Link + body_redacted 审计结构 + 反向擦除闭包索引；幂等再擦；原信封不动、总数+1、正文物理消失断言；脚本/测试级，不接任何公共入口，hardDelete 仍 BLOCKED。
- 每片主证据=命令级 + os.tmpdir 隔离 userData；vitest/tsc/既有 12 个 m3 verify 全回归、bundle 确定性双跑零 diff、HANDOVER 逐条、显式 add 提交后停等验收。

## 12. 验收矩阵（D3a 完成口径）

| 类 | 要求 |
|---|---|
| 三层隐私 | 永久信封只剩族/时间/角色类/随机 token，grep 不到正文、正文哈希与任何人生对象引用；关联与内容可分别墓碑化 |
| Registry | 每类事件七项登记、关联体严格判别联合无开放字段、未知类型/字段 fail-closed、加载时重验三层组合、敏感度下限只升不降 |
| 读取边界 | 四端口分层；preload/IPC 静态守卫证明无通用正文读取与 redaction 通道 |
| 业务独立 | 提案/授权当前态来自权威记录；内容体擦除不阻断启动、不复活候选、不报错 |
| 事务/崩溃 | 文件端三层同生共死；web 端逐键杀进程重载收敛无悬空；半截可恢复 |
| 迁移 | archive/inline 全量三层、哈希对账、重入幂等、激活边界清晰、旧明文备份升级后才移除 |
| 擦除预埋 | primitive 幂等、body_redacted 总数+1、原信封不动、无公共入口、hardDelete BLOCKED |
| 导出导入 | 便携/审计分档；redacted 永不补正文；v1–v4 兼容、清空重导往返一致 |
| 回归 | 12 个 m3 verify + 五模式同步 + D2 全矩阵扩展全过；vitest/tsc/bundle 纪律不回退 |
| N/A | UI/公共 IPC/真实全域擦除/备份传播/HMAC 实装=N/A 并注明归 D3b |

## 13. v0.1 → v0.2 差异表（对应评审裁决）

| # | 评审意见 | v0.1 | v0.2 |
|---|---|---|---|
| 一 | 信封永久身份关系 | 信封保留 object_id/proposal_id/idempotency_key/body_ref | 拆三层：最小信封只留族/时间/角色类/随机 audit_token；全部引用进**可擦关联体** |
| 二 | body_id 不是删除凭证 | 称随机 body_id 为随机删除凭证 | 定位符/墓碑 token/D3b HMAC 三层分离，删除错误措辞 |
| 三 | 分类不能只看自由文本（Q1 改判） | classifyEventBody + 治理整包留信封 | 穷尽 EventRegistry 七项、逐字段白名单三分投影、未知 fail-closed；治理逐字段拆 |
| 四 | web 多键非原子（Q3 条件通过） | catch 回滚 | localStorage/mp WAL（prepared→覆盖→committed，启动收敛），写明能力边界 |
| 五 | body_redacted 自相矛盾 | 无 body 却带字段、强制 object_id、擦后数量不变 | subject_kind=event_body_tombstone 独立审计结构；request_ref 不进信封；总数 +1 |
| 六 | Proposal 不能依赖可擦正文 | rebuildProposals 读 body | ProposalRecord 权威桶；附**全仓消费方审计表**（补出 main.cjs 授权、ObjectHistory 两处漏网消费） |
| 七 | 不可变性生效点（Q5 改判） | "唯一窗口补 body_ref" | ledger_format_version + activation 代 + 维护态/受控重启，激活后信封永不可改 |
| 八 | 快照擦除闭包（Q2 有条件通过） | 完整快照 body | 保留完整快照 + 对象→全部历史 body/link/导出/备份/幂等指纹反向擦除闭包 |
| 九 | 导出分档 | v4 默认带全部 body | portable 默认不带正文；full_audit 显式+提示+优先加密；墓碑永不补正文 |
| 十 | D3a-3/D3b 边界 | 已有限制 | 明确 primitive 四不（无 IPC/不自动触发/无回执/不解封），纵切改五片 |
| — | Q4 改判 | body_id 随机/历史 uuidv5/HMAC 留位（措辞含"凭证"） | 同方案但仅称定位符，墓碑凭证与 HMAC 独立 |
| — | Q6 改判 | D3a-0…3 四片 | D3a-0…4 五片（Registry/消费者审计先行，历史迁移与 redaction 后置独立成片） |

## 14. 两处实现选择的最终裁决（v0.2.1 复签结论）

1. **文件端关联体/内容体分文件**：`event-links.json` + `event-bodies.json`（否决物理合并；隔离敏感度、避免写放大与 tmp 反复复制全文、为 D3b 独立加密/密钥轮换/密码学擦除留路；D1 多文件事务已具备）。**Web 端**可单键 `gp:event-erasable`（内部分两张表）以减少多键撕裂；三端语义一致、物理布局不强求一致。
2. **ProposalRecord 独立最小桶：有条件通过**——唯一候选当前态、归 Workspace/Candidate 域、状态机完整、纳入导出/备份/迁移/擦除矩阵、8B 走正式迁移且不双写、其历史 proposal 快照随 D3b 闭包同擦（约束已落入 §7.1）。

## 15. v0.2 → v0.2.1 短差异表（编码前规范收口）

| # | 复签意见 | v0.2.1 收口 |
|---|---|---|
| 1 | 文件端不合并 Link/Body | 文件端 event-links.json + event-bodies.json；web 单键合并；语义一致物理可异（§4.1/§14） |
| 2 | LinkBody 去开放字段 | 删 extra_refs，改七支严格判别联合（.strict），scope/source/type 全封闭枚举或受约束标识符；Registry 加载时重验三层组合（§2.2/§3） |
| 3 | body_redacted 统一信封 | 取消第二套特殊字段：occurred_at=redacted_at、audit_token=随机凭证，目标 body_id/request_ref/算法进 RedactionEventLink，HMAC 凭证归独立 ErasureReceipt（§9.1） |
| 4 | 擦后防旧命令复活 | erased-command tombstone（无正文指纹）+ ERR_CONTENT_ERASED 稳定结果，D3a 定接口、D3b 真实替换（§4.2） |
| 5 | WAL 自身是敏感副本 | 纳入擦除/重置矩阵、恢复即清、不导出不备份不日志、配额预检+大小上限、损坏 fail-closed、prepared 时阻塞业务读、统一 reset 协调器、双倍占用超限即败（§5.3） |
| 6 | 迁移计数公式过死 | Registry 分别算 expected envelope/link/body 三计数对 actual 与 quarantine；影响顺序/关系/授权的坏事件阻断 activation（§8.2） |
| 7 | 读取端口收紧 | 四端口（默认只信封/对象历史按对象/full_audit 导出/主进程内部），preload 静态守卫无通用 body 读取与 redaction 通道（§6） |
| 8 | D3a-0 出口标准 | 八项附加标准（§11 D3a-0），全部满足才进入 D3a-1 |

## 16. D3a-2-hardening-2 语义收口（二次评审裁决，2026-09-10）

D3a-2-hardening 后二次评审提出 4 P0 + 2 P1，本节为最终冻结口径；实现已按首选方案落地。

### 16.1 内容体三态：present / redacted / omitted_by_export（P0-1）

- **present**：payload 非空、content_sha256 必填、redacted_at=null、带 body_kind——正文可读取。
- **redacted**：payload 与 content_sha256 均为 null、redacted_at 必填、**保留 body_kind**——已执行擦除的不复活墓碑；portable 导出**必须携带**，不能与"省略"混为一谈。
- **omitted_by_export**：payload 与 content_sha256 均为 null、**无 body_kind、无 redacted_at**、`omitted_by:'portable_export'`、`source_schema_version='gp-import-omitted-v1'`——便携导出有意未带正文，**不是擦除**；同源 full_audit 包仍可补回。
- 硬验收：portable 导入 → 落盘 → **销毁 adapter → 同目录重新构造加载**必须成功，三态不互相降级；`has_content_body` 审计事实不被改写（缺体不改成 false，而是落 omitted 占位）。
- portable 导出**始终携带 bodies 数组**（present-only 数据为空数组，固定包形状）；full_audit 携带全部 body。

### 16.2 导入事件不进内联账本：ImportAlignmentStub（P0-2）

- v4 三层导入**不再**逆向拼"骨架 LedgerEvent"（禁止 source_class 强转、缺体伪造 `payload:{}`、redacted 改写成新 body_redacted 业务事件、`as unknown as` 绕 Schema）。
- 导入事件只进入三层存储 + 独立 **AlignmentStub 桶**：文件端 `event-alignment-stubs.json`、Web 端并入 `gp:event-erasable.stubs`、内存端 stubs Map。
- stub 字段（.strict()）：event_id / ledger_seq（**目标**）/ source_ledger_seq（**来源**）/ event_type_family / event_type_envelope_safe(nullable) / occurred_at / actor_class / source_class / origin='v4_import'。
- `getAllEvents()` 等内联账本 API **读不到任何导入事件**；加载闭合规则：每条信封恰好对应"真实内联事件"或"导入存根"之一，不重不缺，信封数=inline+stub，seq 0..n-1 连续，stub.seq=信封 seq，逐信封 validateTripleConsistency，违反报 ERR_STORAGE_CORRUPT。

### 16.3 文件端导入内存原子：next-state 一次性交换（P0-3）

- JsonFileStorage.commitImportBatch 在 `cloneWorkView()` 工作视图上完成整包解析、冲突检测、seq 分配与一致性校验；**一个 FileTransaction 成功后才把 work.\* 一次性赋回 live 视图**；任何预检/事务失败，live 内存与磁盘都保持导入前。
- 导入批次 dirty 桶**不含 events**（导入事件不写内联账本）。
- 内存端保留快照回滚；Web 端保留快照回滚，但 recovery_required 时不回滚（防止磁盘已新、内存强制回旧）。

### 16.4 源 seq / 目标 seq 分离与导入幂等（P0-4）

- 来源账本顺序存 `stub.source_ledger_seq`；目标账本重新分配连续 `ledger_seq`；重复判定**忽略目标 seq**，用 `tripleContentEqual` 比较整三层（信封比较时双方 ledger_seq 归零）。
- 每次导入生成稳定 **import_id** = checksumOf(canonical{mode, objects 按 id 排序, triples（ledger_seq 归零）, proposal_records 按 id 排序})，写入 ImportSummary；同一包二次导入返回同 import_id、events_appended/objects_inserted=0、generation 不增。

### 16.5 WAL 校验和措辞（P1-1）

- `after_checksum`（普通 SHA-256）统一表述为**完整性/意外损坏检测**：能改 localStorage 的主体也能重算校验和，**不是真实性证明、不是防篡改凭证**；真实性/HMAC 保护留 D3b。

### 16.6 recovery_required 下普通 clear() 也锁死（P1-2）

- BrowserStorageAdapter 进入 recovery_required 后，普通 `clear()` 同样先过 assertAlive 被拒，不能借清空绕过 WAL 锁定。
- 新增 **forceResetAfterRecovery()**：仅 recovery_required 可用（健康态抛 ERR_INVALID_STATE），先 convergeWalBeforeReset 再清业务键；只供"已向用户展示风险并取得确认"的重置协调器调用，**不进 renderer/preload 公共通道**（静态守卫锁定）。

## 17. D3a-2-boundary-closeout 边界收口（三次评审裁决，2026-09-11）

hardening-2 原评审项通过后，复核发现 3 个由"导入存根"引出的边界问题；本节为冻结口径，不改架构、不进 D3a-3，hardDelete 继续 BLOCKED。

### 17.1 Kernel 公开导入整包 fail-closed（P0-1）

- `Kernel.importFromExport()` 是公开导入路径，冲突语义必须与存储层 `commitImportBatch` 一致：**v4 同 event_id 异三层内容 = ERR_ID_CONFLICT，在任何写入前整包拒绝**，不再 `event_parse_failures += 1; continue` 后继续写其余对象/事件/候选。
- 对象、ProposalRecord 的同 ID 异内容同样整包 fail-closed；本导入能力定位为"空库恢复 / 同源重放"，通用"两库选择性合并"以后另立 Merge Plan，不混入恢复导入。
- legacy v1–v3 的非法 Schema 数据也改为直接抛 ERR_IMPORT_INVALID（不再计数后继续）；`event_parse_failures/object_conflicts` 字段保留在 ImportSummary 中兼容外部读取，但新路径不再 push/计数。
- 硬验收必须**经过 Kernel.importFromExport**（而非只直调存储层）：包内存在一个冲突时，同行的"无辜旁观者"对象/候选也全部不落地，generation 不推进。

### 17.2 内容体三态转换状态机（P0-2）

唯一判定函数 `classifyBodyTransition({existingBody, incomingBody, envelopeEqual, linkEqual})`，Kernel 预检与三后端共用同一结论：

| 既有 → 导入 | 结论 | 语义 |
| --- | --- | --- |
| present → 同 present / omitted → 同 omitted / redacted → 同 redacted（三层一致） | idempotent | 幂等跳过 |
| omitted → present（信封除 seq 外一致、link 一致） | restore | **内容补全**：同一原子事务删旧 omitted 占位、写入 present、重指 bodyEventIndex |
| redacted → present / redacted → omitted | reject_redacted_revival | 永久拒绝 ERR_CONTENT_ERASED，备份/full_audit 也不得复活 |
| present → omitted | skip_downgrade | 幂等跳过，绝不用 portable 把本地 present 降级 |
| present/omitted → redacted | reject_redaction_by_import | 导入路径不执行擦除，留给 D3b 擦除协调器 |
| 其余一切差异（含补全但信封/link 不一致、同态异内容、单边 null） | conflict | ERR_ID_CONFLICT |

- 补全不追加第二条信封/存根（events_appended=0），ImportSummary/ImportBatchResult 新增 **content_bodies_restored**（本次实际从 omitted 补成 present 的事件数）；补全是真实状态改变，**generation 推进一次**；纯幂等跳过不推进。
- 三后端同语义；文件端补全批次事务失败时 work 视图丢弃，同实例内存与磁盘都仍是 omitted（硬验收含"销毁实例、同目录重建"）。

### 17.3 权威账本头 getLedgerHead（P0-3）

- 引入 ImportAlignmentStub 后，`getAllEvents()` 只返回真实内联事件，三层信封 = 内联 + 存根；**getAllEvents().length 不再等于账本下一序号**，禁止用它推断擦除切点。
- 三后端新增权威端口 **getLedgerHead() → {next_event_seq, last_event_seq, generation}**：从三层信封的最大 ledger_seq 计算（兼容 seq 缺口），空库 `{0, null, 0}`；该端口不进 preload 通用白名单。
- `RequestErasure.cutoff_event_seq` 必须取 `getLedgerHead().next_event_seq`（cutoff_generation 取 `head.generation + 1`，两切点统一走 `buildErasureCutoffs`，详见 §18.3），缺端口 fail-closed（ERR_STORAGE_STATE），擦除范围覆盖切点前的内联事件与导入存根。
- `gp:data:state` 的治理当前态改由 `projectGovernanceCurrentState(getEventTriples())` 计算（返回字段更名 **governanceCurrentState**，并附带 ledger_head），不再 `getAllEvents().filter(governance)`；`gp:data:session` 的内联事件投影刻意保留（导入事件无内联 payload，不驱动 renderer 投影，已加注释）。

## 18. D3a-2-final-invariant-fix 最终不变量收口（四次评审裁决，2026-09-12）

boundary-closeout 三个原定 P0 主体成立后，复核发现两个会造成"导入当次成功、重启后损坏/序号分叉"的遗漏 P0 与一项语义冻结；本节为冻结口径，不改架构、不进 D3a-3，hardDelete 继续 BLOCKED。

### 18.1 present→omitted 跳过前必须三层一致（P0-1）

- 旧实现中 `classifyBodyTransition` 对"本地 present、导入 omitted_by_export"**无条件**返回 skip_downgrade：损坏包只要把内容体做成 omitted，就能在同一 event_id 下篡改永久信封（audit_token/source_class 等）或关联体（object_id/thread_id/scope_ref 等）而被静默跳过。
- 冻结规则：present→omitted 只有在 **envelopeEqual（忽略目标 seq）&& linkEqual** 时才 skip_downgrade；任一不相等一律 **conflict / ERR_ID_CONFLICT 整包拒绝**。
- Kernel 公开路径硬验收（必须经过 `Kernel.importFromExport`，不能只直调存储层）：三层一致→幂等跳过且 generation 不变；link 被改→整包拒；信封 audit_token/source_class 被改→整包拒；冲突时包内夹带的"旁观者"新对象也不落地。

### 18.2 权威账本头与 seq 分配器加载期闭合（P0-2）

- `getLedgerHead()` 从三层信封算 head，但真正分配 seq 的 `CommitState.nextEventSeq` 从 storage-meta 初始化；二者缺加载期交叉验证时，meta 缺失/回退/错配会让下一次写入产生重复或跳跃 seq——**测试当次可能正常，销毁适配器重建后才损坏**。
- 冻结加载规则（文件端与 Web 端一致）：
  1. 三层权威关系恒为 `meta.nextEventSeq === max(envelope.ledger_seq) + 1`；
  2. **三层数据已持久化**（文件端 event-envelopes/links/bodies 任一在、或 stubs 文件非空；Web 端 gp:event-erasable 存在）时，meta 缺失 **fail-closed（ERR_STORAGE_CORRUPT）**，禁止按 `events.length` 回退；meta.nextEventSeq 偏大或偏小同样拒绝；
  3. 只有**真正的旧内联库**（无三层持久数据，信封由内联账本回填）才允许从内联投影派生初始序号；meta 若存在仍须与投影序号相等；
  4. 加载完成后三方交叉核对：`CommitState.eventSeqHead.next_event_seq === getLedgerHead().next_event_seq === 信封 max seq + 1`；
  5. 三后端 `commitImportBatch` 在落盘前对工作视图做同一闭合断言，不闭合整批放弃（文件端 work 视图丢弃、内存/Web 快照回滚），**失败加载不修改任何持久数据**。
- 文件端注意：flush 总会写一个空 stubs 桶，空 stubs 文件不构成"三层已持久化"，只有非空 stubs 且缺三层文件才按损坏处理。
- 硬验收含"销毁适配器、同目录/同 localStorage 重新构造"：portable 导入→重建→续写内联事件，新事件 seq 正好接续最后一个信封，再次重启仍闭合。

### 18.3 cutoff 排他边界冻结（封板 off-by-one 修正：方案 A 统一排他上界）

- `RequestErasure.cutoff_event_seq` / `cutoff_generation` 都是**排他上界**：事件在擦除范围内 ⇔ `ledger_seq < cutoff_event_seq`（**严格小于**），世代同理 `generation < cutoff_generation`。
- 两个切点的**取值形态不同**（这是封板时修正的 off-by-one）：
  - `cutoff_event_seq = getLedgerHead().next_event_seq`——事件序号语义是"下一条将分配的号"（max+1 形态），直接作排他上界；
  - `cutoff_generation = getLedgerHead().generation + 1`——`generation` 是"请求前最后一个已存在世代"（max 形态），若直接传入再用严格 `<` 会把它错误排除（10 < 10 为假）；加一后，请求前所有 `generation ≤ 10` 都落在 `< 11` 内，而请求自身提交后世代才推进到 11 = cutoff，恰好被排除。
- 统一由纯函数 `buildErasureCutoffs(ledgerHead)` 冻结（主进程与测试共用，禁止各自手算），带非负整数与 `Number.MAX_SAFE_INTEGER` 上限保护，超限 fail-closed；D3b 禁止用 `<=` 把请求事件纳入，也禁止两字段混用不同比较符。
- 字段名保留 `cutoff_event_seq` / `cutoff_generation`（兼容已登记请求，语义等同 `*_exclusive`）；Schema 以 `ERASURE_CUTOFF_IS_EXCLUSIVE` 常量与 JSDoc 写死，main.cjs 切点处同口径注释。

