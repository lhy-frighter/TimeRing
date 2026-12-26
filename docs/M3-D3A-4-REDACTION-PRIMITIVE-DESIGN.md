# M3-D3a-4 设计：Redaction Storage Primitive 与墓碑审计验证（v0.2）

- 状态：**v0.2，待最终签认；复签前不写任何运行时代码**
- 日期：2026-09-16
- 上游：D3a-3-4 已封板（92b4cc7，PASSED/FROZEN），三层权威（triple_authoritative）激活链已成立
- 下游：D3b 全域擦除协调器（ErasureRequest 执行、ErasureReceipt/HMAC、备份/归档 DEK 吊销、对象当前态擦除、UI、Web 激活密钥方案）
- hardDelete：**全程继续 BLOCKED**

## 0. v0.1 → v0.2 差异表

| 项 | v0.1 | v0.2（裁决后） |
|---|---|---|
| Q1 世代语义 | 建议 redaction 不推进 generation，只推进 seq | **改判：有实际擦除的成功批次 generation +1、next_event_seq +N；全 no-op 批次（目标全部 already_redacted/omitted/nothing）两者均不推进** |
| Q2 审计关联体 Schema | RedactionEventLink.target_body_id 必填、target_link_id 可空 | **两者皆可空，但 refine「至少一个非空」；冻结 target_link_id = 被擦关联体所属原 event_id（link 无独立 ID）；link-only 目标 target_body_id=null。Schema 在首个生产者落地前修改，无历史数据迁移成本** |
| 平台范围 | 三后端（JsonFile/Browser/Memory）实现同语义原语，含 Browser WAL redaction | **JsonFileStorage 是本片唯一生产运行时实现；Memory 仅作纯函数/事务模型测试替身；BrowserStorage 不实现 redaction（后置到 Web 密钥与激活方案立法后），当前禁止只擦 shadow 而保留 inline 全文** |
| Q3 omitted 目标 | 建议跳过 | **裁决通过**：omitted_by_export 永不转 redacted，跳过并返回 target_omitted |
| Q4 加密归档 | 建议原语不触碰、回执带警告位 | **裁决通过**：legacy_archive_still_contains:true 必带；D3b 未吊销 DEK/重密封前不得签发全域擦除成功回执 |
| Q5 幂等 | 建议不新增台账、以当前状态为据 | **裁决通过并补限制**：redaction_id 只是调用期关联、不是持久幂等键；重放只保证「不重复擦、不重复追加审计」，不保证复现第一次内部回执；changed 批次原子提交，no-op 重放不推进 generation/seq |
| 切片 4-2 | 含 Browser WAL redaction | 改为导出/重导不复活、投影失效、权限静态守卫；**不实现 Browser redaction WAL** |

## 1. 一句话定位

D3a-4 只在**已经是 triple_authoritative 的文件端三层账本**上，提供一个主进程内部的存储原语：把指定事件的**可擦关联体**与**内容体**原子替换为墓碑，并为每个被实际擦除的目标追加一条 `body_redacted` 永久审计事件。

它**不是**全域擦除：不擦对象当前态、不擦备份、不擦激活期加密归档、不签发「擦除成功」回执、不被 ErasureRequest 自动调用、不进 renderer/preload/IPC。它证明的是「三层账本内部，正文与关系可以被真正、原子、不可复活地移除，而永久信封仍然成立」。

## 2. 边界（硬约束）

### 2.1 本片做什么

1. kernel 纯函数：redaction 闭包规划器、`body_redacted` 的 Registry 生产者条目与严格输入 Schema（含 v0.2 关联体改字段）、墓碑替换/审计事件构造器。
2. **JsonFileStorage** 的内部存储端口 `redactEventTriples`：单事务完成「body 替换 + link 替换 + 审计信封追加 + meta 推进」。
3. MemoryStorage 以**测试替身**身份实现同一事务模型，供纯函数与事务语义契约测试；不声称生产激活能力。
4. 重启闭合、字节级无残留、导出不复活、Session/历史投影不泄露的验证。
5. 冻结 erased-command tombstone 接口契约（markCommandErased 端口已于 D3a-2 在三后端落位，本片补跨后端契约验证，不接 D3b 编排）。

### 2.2 本片不做什么（全部后置 D3b 或更后）

- 不执行 ErasureRequest、不读 cutoff 编排擦除、不生成 ErasureReceipt、不做 HMAC/密钥化覆盖凭证。
- 不擦 `gp:raw-materials` 对象当前态、草稿、view-cache、reminder 状态、幂等台账正文指纹的真实替换编排（接口在、编排不在）。
- 不碰迁移期加密归档（`legacy-event-archive.enc` / `migration-provenance.enc`）与任何备份；不吊销 DEK。
- **不实现 BrowserStorage redaction**：纯 Web 当前最高只到 inline_with_validated_shadow，擦 shadow 而 inline 仍含全文是假擦除；Web redaction 与 Web 激活/密钥方案（口令派生 / WebCrypto+IndexedDB CryptoKey / 自持恢复密钥，三选一）一同后置。
- 不新增 renderer/preload/IPC 通道（含只读通道）；不加 UI、不加生产按钮。
- 不处理 inline_only / validated_shadow 文件库（内联 event-ledger 仍是权威且含全文，无法真正擦）；不触发激活、不迁移。
- hardDelete 继续 BLOCKED。

### 2.3 平台与模式门（v0.2 收口）

- **JsonFileStorage：本片唯一生产运行时实现**。`redactEventTriples` 仅在 `recognizeLedgerMode() === triple_authoritative` 时允许；inline_only / inline_with_validated_shadow / activating / recovery_required 一律拒绝（错误码实现时统一为 `ERR_LEDGER_STATE` 或专门的 `ERR_REDACTION_REQUIRES_TRIPLE`，三后端同口径）。
- **MemoryStorage**：永不 triple，生产不可达；以测试替身实现事务模型（副本构造、计数、generation/seq 语义、失败回滚），测试中用既有构造缝注入 triple 状态，文档与接口注释必须写明「非生产能力」。
- **BrowserStorage：本片不提供 redactEventTriples 实现**（端口缺省即不可调用）；其 markCommandErased 既有实现保留并继续按 §7 独立验证。未来 Web redaction 的前置是 Web 激活立法，禁止在 shadow 态提供任何「擦三层、留 inline」的半擦除入口。
- legacy 文件库的擦除路径属于 D3b（先激活再擦，或 D3b 另立专门流程），本片不预设。

## 3. 已就位资产盘点（不重复造轮子）

以下能力在 D3a-0～3-4 已封板存在，D3a-4 直接复用：

- `RedactedEventBodySchema`（event-layers.ts）：判别联合支，`body_status:'redacted'`、`payload:null`、`content_sha256:null`、`redacted_at` 必填；保留 `body_id/body_kind/source_schema_version/created_at` 作为定位与形状事实。
- `RedactedEventLinkSchema`：仅 `link_kind/link_status:'redacted'/event_id/event_type/redacted_at/tombstone_token`，不含任何关系字段。
- `RedactionEventLinkSchema`（present，`link_kind:'redaction'`）：v0.2 改为 `target_body_id` 可空、`target_link_id` 可空、二者至少一个非空（见 §4.1）；`erasure_request_ref?`、`credential_alg_version?` 本片调用时恒为 null（D3b 才传）。
- `RedactionAuditMetadataSchema`（`metadata_kind:'body_redacted'`，只记凭证算法位）。
- `ENVELOPE_SAFE_EVENT_TYPES` 已含 `body_redacted`；linkless 规则限定 `actor_class=system && source_class=system` 且仅 export 族无关联——`body_redacted` **带 RedactionEventLink，不是 linkless**。
- 三态内容体 present / redacted / omitted_by_export 与导入防复活（redacted→present 永久 `ERR_CONTENT_ERASED`）。
- `appendTriplesNative`（triple 唯一原生写入器，work-view 原子、失败内存/磁盘双回滚）与文件端 FileTransaction。
- `markCommandErased(key, command)` 端口与三后端实现（D3a-2 落位，命中后同键重放 `ERR_CONTENT_ERASED`）。
- Session DTO / ObjectHistory 限域投影已不下发 payload/content_sha256/body_id。

**本片真正新增的运行时能力只有两块**：①Registry 中 `body_redacted` 的生产者条目、RedactionEventLink 字段收口与 kernel 纯函数；②文件端「替换 + 追加 + meta 推进」单事务原语（Memory 测试替身同模型）。

## 4. 三层擦除语义（冻结）

对每个被实际擦除的目标事件（以 event_id 标识）：

| 层 | 动作 | 结果 |
|---|---|---|
| 永久最小信封 EventEnvelope | **不可变，零改动**（含 `has_link_body/has_erasable_body` 标志位、seq、audit_token、audit_metadata） | 证明「曾发生」 |
| 可擦关联体 EventLinkBody | present 支 → `RedactedEventLink`（新随机 tombstone_token，redacted_at） | 不再能关联到具体对象/提案/会话/授权 |
| 内容体 EventBody | present 支 → redacted 支（同 body_id，payload/content_sha256=null，redacted_at） | 正文与正文哈希同生共死 |
| 审计 | **追加**一条新的 `body_redacted` 原生三层事件 | 每实际擦除一个目标，账本总数 +1 |

冻结细则：

1. **擦除单位是整条 triple 的可擦部分**：目标有 present body 则擦 body；有 present link 则擦 link；两者在同一原语批次内按目标一起处理。link-only 事件（部分治理/对话事件无 body）只擦 link，其审计关联体 `target_body_id=null`、`target_link_id=<该目标原 event_id>`。
2. **target_link_id 语义冻结**：EventLinkBody 没有独立 ID，它以所属 event_id 标识；因此 RedactionEventLink.target_link_id 一律填**被擦关联体所属原事件的 event_id**（body+link 同擦时，target_link_id 也是该 event_id）。target_body_id 仍是内容体自己的随机 body_id。
3. linkless 审计事件（exported/imported）既无 present link 也无 body，不是合法擦除目标；规划器列为 `nothing_to_redact` 跳过，不计审计事件。
4. `omitted_by_export` 体**不是**合法 redaction 目标（Q3 裁决）：本地本就没有正文，改写成 redacted 等于在未持有内容时宣称「已擦除」，污染不复活语义。规划器返回 `target_omitted` 跳过；omitted 与 redacted 两种状态**永不互转**。
5. 已经 redacted 的目标：幂等跳过（见 §6.4），不二次墓碑化、不追加第二条审计事件、不更换 tombstone_token。
6. redacted body 保留 `body_kind`（snapshot/delta/proposal/legacy_inline 形状标记）；redacted link 保留 `link_kind` 与 `event_type` 枚举。这些枚举值在 D3a-0 已逐类型论证为不构成身份关系图；未来某类型若被重新判定敏感，走 Schema 升级，不在本片开口子。
7. 信封 `has_*` 标志不改：它们表达「存在可擦层记录」，redacted 记录仍然存在；三层一致性校验对「present 信封 + redacted body/link」本就闭合。

## 5. kernel 纯函数层（D3a-4-0）

### 5.1 RedactionEventLink Schema 收口（首个生产者落地前改，无迁移成本）

现状（event-layers.ts）：`target_body_id: z.string().min(1).max(160)` 必填、`target_link_id: Uuid.nullable().optional()`。v0.2 改为：

- `target_body_id: z.string().min(1).max(160).nullable()`（locator，非凭证；link-only 为 null）；
- `target_link_id: Uuid.nullable().optional()`（值 = 被擦 link 所属原 event_id；无 link 擦除时为 null）；
- `.refine(d => d.target_body_id !== null || d.target_link_id != null, { message: 'redaction link requires at least one target' })`；
- 其余字段（erasure_request_ref、credential_alg_version）维持可空，本片恒 null。
- 同步更新 Session DTO/投影中对 RedactionEventLink 的读取（target 字段不下发 renderer 之外的通用通道；redaction 族本就无 object 归属）。

### 5.2 Registry 新增 body_redacted 生产者

- EventRegistry 增加 `body_redacted` 条目：family=`audit`；envelopeProjection 产出 `event_type_envelope_safe='body_redacted'`、`actor_class='system'`、`source_class='system'`、严格 `RedactionAuditMetadata`；linkProjection 产出收口后的 `RedactionEventLink`；bodyProjection 恒为 null（bodyKind='none'，不产生 EventBody 记录）。
- 严格输入 Schema（.strict()）：未知字段、把 erasure_request_ref 写成自由文本、target 两者皆空、target_link_id 非 UUID、metadata 与类型错配全部 fail-closed。
- 反例测试：body_redacted 夹带 before/after/object_id/reason/自由字符串字段一律拒绝；双 target 皆空拒绝；body_redacted 伪装 linkless 被拒；非 system actor/source 被拒。

### 5.3 闭包规划器 planEventRedaction（纯函数、只读语义）

```
planEventRedaction(input: {
  triples: EventTriple[],            // 当前三层权威全量（只读）
  scope:
    | { kind: 'events'; event_ids: string[] }      // 显式目标
    | { kind: 'objects'; object_ids: string[]; proposal_ids?: string[] }, // 闭包
  redaction_id: string,              // UUID，调用期关联，不落永久台账（见 §6.4）
  now: string,
}): RedactionPlan
```

- objects 闭包：扫描 **present link**，凡 Lifecycle/Conversation/Context 支 object_id 命中、Candidate 支 proposal_id 命中的事件，其 present body（created/confirmed 的 snapshot、updated 的 delta、proposed 的 proposal、document_imported/artifact_generated 等）全部入目标集——这是「完整快照是对象正文第二份副本」闭包的执行点。
- 只依据 present link/body 的存在性与白名单关联字段判定，**不读取 payload 内容做决策**。
- 每目标输出：event_id、target_body_id（present 时）、target_link_id（=event_id，present link 时）、disposition（`redact_body_and_link | redact_link_only | already_redacted | target_omitted | nothing_to_redact | unknown_event | envelope_missing | corrupt_triple`）。
- `unknown_event / envelope_missing / corrupt_triple` 为 blocking，整规划失败，不产生部分计划。
- 规划确定性：同输入同输出；redaction_id 不影响目标解析。

### 5.4 变更构造器 buildRedactionChanges（纯函数）

- 仅对 disposition=redact_* 的目标（即「本批次实际变更集」）产出：①RedactedEventBody/RedactedEventLink 替换记录（经对应 Schema.parse，tombstone_token 由可注入随机源生成，测试固定、生产 crypto.randomUUID）；②每目标一条 body_redacted 审计 EventTriple（经 Registry 投影 + 身份物化，seq 留空由存储端分配，与 appendTriplesNative 同规则），其 RedactionEventLink 的 target 字段按 §4.2 冻结语义填；③expected counts（changed 目标数、替换 body 数、替换 link 数、追加信封数）。
- 审计事件顺序：按目标当前 ledger_seq 升序追加，保证可复现。
- 纯函数层不碰存储。

## 6. 存储原语 redactEventTriples（D3a-4-1，文件端生产 + Memory 测试替身）

### 6.1 端口形状

```
redactEventTriples(req: {
  redaction_id: string,              // 调用期关联，不落永久台账
  targets: RedactionTarget[],        // 已由规划器+构造器定型
  replacements: { bodies: RedactedEventBody[]; links: RedactedEventLink[] },
  audit_triples: EventTriple[],      // body_redacted，seq 未分配
  expected: { generation: number; next_event_seq: number },
  now: string,
}): RedactionReceipt
```

- JsonFileStorage 实现生产端口；MemoryStorage 实现同模型作为测试替身（接口注释标注非生产）；BrowserStorage **不实现**（端口缺省）。
- MainProcessAdapter 不实现、preload 不暴露、Kernel 公共 API 不导出动作（仅 @internal 规划/构造供未来主进程 ErasureCoordinator）。

RedactionReceipt（内部存储回执，**不是** ErasureReceipt，不含凭证值、不面向用户、不保证重放复现）：

```
{
  redaction_id,
  changed: boolean,                  // 本批次是否有实际擦除
  redacted_event_ids: string[],      // 本次实际擦除
  already_redacted: string[],
  target_omitted: string[],
  nothing_to_redact: string[],
  audit_event_ids: string[],
  audit_event_seqs: number[],
  head_before: { generation, next_event_seq },
  head_after:  { generation, next_event_seq },
  legacy_archive_still_contains: true,  // 恒 true
}
```

### 6.2 模式与乐观门

- 文件端进入即断言 triple_authoritative（§2.3）；activating/recovery_required 的全局只读门已在 D3a-3-2 封板，原语不豁免。
- expected head 与当前 CommitState 不符 → `ERR_VERSION_CONFLICT`，零修改。

### 6.3 世代与序号（Q1 改判后冻结）

- **changed 批次（至少一个目标被实际擦除）**：`generation += 1`；`next_event_seq += N`（N = 本批次审计事件数 = 实际擦除目标数）。审计信封 ledger_seq 从 head_before.next_event_seq 连续分配；meta 随同一事务落盘。
  - 理由：redaction 是真实持久化事务，改变历史投影与缓存，乐观并发基线必须前移，否则旧 writer/缓存看不到变化。
  - 账本头不变量（meta.nextEventSeq === max(envelope.ledger_seq)+1）继续成立；激活边界（activation_generation_exclusive / activation_event_seq_exclusive）是历史固定值，不受影响。
- **no-op 批次（目标全部 already_redacted/target_omitted/nothing_to_redact）**：**generation 与 next_event_seq 均不推进**，不追加审计信封，不产生文件写入（文件端不触发事务），receipt.changed=false。
- 失败批次：零推进、零写入（见 §6.5）。

### 6.4 幂等即状态（Q5 裁决 + 限制）

- **不新增持久 redaction 台账文件**。幂等的唯一依据是三层当前状态：重放同一请求时，规划器对已 redacted 目标返回 already_redacted，present 目标继续擦；审计事件不会为已 redacted 目标重复追加。
- `redaction_id` **只是调用期关联，不是持久幂等键**：它在 D3a 阶段不写入任何永久记录（RedactionEventLink.erasure_request_ref 本片恒 null；redaction_id 本身不进信封/link/body/meta）。
- 重放保证边界：只保证「不重复擦、不重复追加审计事件、不重复推进 generation/seq」；**不保证**重放返回与第一次相同的内部回执（第一次 changed=true 且推进，第二次 no-op 且不推进，这是正确语义而非错误）。
- D3b 传入 erasure_request_ref 后，请求关联随 RedactionEventLink 落盘，且该关联体本身未来可被再擦；全域幂等（同一 ErasureRequest 的崩溃续跑）由 D3b 协调器基于当前状态规划，D3a 不预置台账。
- 崩溃在事务中途：文件端 FileTransaction 的 prepared/committing 恢复语义已封板，原语复用同一套，不另造恢复路径。

### 6.5 文件端原子性（Memory 同模型）

- **JsonFile**：clone WorkView + CommitState → 全量预检（目标存在性、present 状态、信封不可变、Schema、seq、ID 冲突、changed/no-op 判定）→ 仅改副本（替换 bodiesById/bodyEventIndex、linksById、push 审计信封、按 §6.3 推进 generation/next_event_seq）→ 单次通用 FileTransaction 提交 envelopes/links/bodies/meta → 成功后一次性交换 live view。**禁止**先替换再调 appendTriplesNative（两个事务）。no-op 批次不发起事务。失败时同实例与重启实例均零变化（沿用 D3a-3-2 hardening 的 work-view 测试范式）。
- **Memory（测试替身）**：副本上完成全部变更后一次性替换内部 Map/计数器；失败不部分可见；generation/seq/no-op 语义与文件端逐项对齐。
- 契约测试同输入同语义（receipt 的 changed/计数/head 前后值）。

## 7. erased-command tombstone 接口冻结（D3a-4-3 验证，不编排）

- `markCommandErased(idempotencyKey, command)` 三后端已实现（文件端、Browser、Memory）：把含正文 canonical fingerprint 的正常幂等台账替换为只含随机/HMAC 命令凭证、命令类型、擦除状态的墓碑；同键重放稳定 `ERR_CONTENT_ERASED`，不重放、不从旧回执恢复正文、不重建对象。
- 本片补**契约级验证**（不依赖 redaction 原语平台范围，三后端继续独立验证）：
  - 标记后同键重放（含重启后）恒 ERR_CONTENT_ERASED；墓碑记录不含正文哈希（哨兵 grep）；墓碑不被普通 GC 当过期记录删除（防重试窗口）。
  - Browser：墓碑替换走既有 WAL，崩溃不留半态（这是 WAL 的既有职责，不等于实现 Browser redaction）。
- 与 redactEventTriples 的分工：**原语不自动调用 markCommandErased**。全域擦除中「哪些命令键对应被擦正文」由 D3b 协调器经 cutoff 与闭包计算后分别调用；本片只保证两个原语各自原子、语义不冲突。

## 8. 不复活 / 导出 / 归档 / 投影边界

1. redacted triple 的导出：portable 与 full_audit 都只导出 redacted 墓碑（body payload=null/hash=null、link 为 RedactedEventLink）+ body_redacted 审计事件；任何档位不得从备份、legacy archive、staging、quarantine 补正文。既有 redacted→present 导入 ERR_CONTENT_ERASED 测试继续成立，本片补「redaction 发生后再导出再导入」端到端断言。
2. full_audit 仍为明文结构、无公共 UI（D3a-2 封板口径不变）。
3. 激活期加密归档（legacy-event-archive.enc / migration-provenance.enc / archive-keys.json）原语无权触碰：无 protector、无 DEK 吊销流程。RedactionReceipt 恒带 `legacy_archive_still_contains:true`；D3b 的擦除闭包必须包含「吊销对应 DEK 或重密封」，在此之前不得签发全域擦除成功回执（Q4）。
4. view-cache / 会话投影：redaction 事务提交后，同一主进程内缓存的 SessionEventView/ObjectHistory rows 必须失效重读（测试：redaction 后 session JSON 与历史 rows 不含被擦目标的 changed_fields/reason/哨兵）。
5. quarantine / 导入暂存：若被擦目标在隔离区有原件副本，D3a 原语不负责（隔离区是迁移期本地受保护区）；D3b 闭包清单必须列入。本片不在回执中声称覆盖隔离区。
6. Browser shadow 态：任何路径下都不得出现「shadow 三层已擦、inline event-ledger 仍含全文」的状态；本片不为 Browser 提供 redaction 入口即天然闭合，测试补一条静态/行为断言（shadow 态调用缺省端口不可达）。

## 9. 切片计划

| 片 | 内容 | 出口 |
|---|---|---|
| D3a-4-0 | RedactionEventLink 字段收口（双可空 + refine）；Registry body_redacted 条目与严格输入 Schema；planEventRedaction 闭包规划；buildRedactionChanges；纯函数 vitest | 不落盘、不动存储事务 |
| D3a-4-1 | JsonFileStorage redactEventTriples（work-view 单事务、模式门、head 乐观门、changed→generation+1/seq+N、no-op 零推进、幂等即状态）；Memory 测试替身同模型；重启闭合、字节哨兵、失败双回滚 | 不碰 Browser redaction |
| D3a-4-2 | 导出/重导不复活端到端（文件端 triple 库 redaction 后 portable/full_audit 墓碑往返）；session/history 投影失效与泄露断言；preload/main/renderer 权限静态守卫；Browser 无 redaction 端口断言 | 不实现 Browser WAL redaction |
| D3a-4-3 | markCommandErased 三后端契约验证；scripts/verify-m3-d3a-4.cjs（隔离 userData：B 激活→造数→objects 闭包规划→redact→重启→字节/投影/导出/重导全链；归档 SHA 前后不变）；全量回归 | 整片封板，停下等验收 |

每片一片一验收，不自动推进。

## 10. 验收矩阵（封板硬项）

**纯函数（4-0）**
1. RedactionEventLink 双 target 可空但至少一个非空：link-only（body=null,link=event_id）合法；双空拒绝；target_link_id 必须等于原 event_id（不一致拒绝）。
2. objects 闭包命中 created snapshot / updated delta / proposed proposal 全部目标，且不命中无关对象；proposal_ids 闭包独立有效。
3. link-only、already_redacted、target_omitted、nothing_to_redact、unknown/corrupt 各 disposition 正确；blocking 项整规划失败。
4. body_redacted Registry：严格字段白名单；夹带 object_id/reason/自由文本/双空 target/非 system 来源全部拒绝。
5. 构造输出经全部 Schema.parse；expected counts 与 plan 的 changed 集严格相等。

**文件端原子性与世代（4-1）**
6. changed 批次成功：generation +1、next_event_seq +N（N=实际擦除数）；多目标批次中第二目标非法或磁盘事务失败后，同实例与销毁重建后均为擦除前状态：generation/seq 不推进、无审计信封、body/link 仍 present。
7. no-op 批次（全 already_redacted/omitted/nothing）：不发起文件事务、generation/seq 不变、无审计信封、receipt.changed=false、目录零写入。
8. 成功批次字节断言：bodies 文件对被擦目标无 payload 哨兵、无 content_sha256；links 文件无 object_id/proposal_id/thread_id/idempotency_key 等关系字段；信封文件中目标旧信封逐字节未改。
9. 审计事件数 = changed 目标数，seq 连续接尾，family=audit、link_kind=redaction、has_link_body=true、has_content_body=false；link-only 目标的审计 link target_body_id=null/target_link_id=原 event_id。
10. 销毁适配器重建：triple 模式识别不变、validateTripleConsistency 通过、无 event-ledger.json 复活、激活元组/Receipt/归档零改动。
11. 文件端非 triple 四态（inline_only/shadow/activating/recovery）调用全部拒绝且零写入；Memory 测试替身仅在注入 triple 夹具下可用并有非生产标注。
12. 重复驱动语义：首次 changed 推进并追加；第二次同请求 no-op、不推进、无新审计、tombstone_token 不变；不保证两次回执相同（断言 changed 一真一假）。
13. redacted 后 portable/full_audit 导出均为墓碑，空库重导入不复活（ERR_CONTENT_ERASED 既有口径）。

**导出/投影/权限（4-2）**
14. redaction 后 session JSON、ObjectHistory rows 不含被擦目标正文/changed_fields/reason/哈希哨兵；redacted 行显示为已擦除形状。
15. preload/main/renderer 静态扫描无 redaction 写通道；MainProcessAdapter 无 redactEventTriples；BrowserStorage 无该端口（shadow 态不可擦，行为/静态双断言）。

**端到端（4-3）**
16. verify-m3-d3a-4.cjs：隔离 userData 走真实 B 激活（复用 3-4 协调器与测试 protector）→ 多对象多事件造数 → objects 闭包 redaction（changed）→ 重启识别/一致性 → 字节哨兵/投影/导出/空库重导全链 PASS；receipt.legacy_archive_still_contains===true，且归档三文件 SHA 前后逐字节一致。
17. markCommandErased 三后端契约：标记→同键重放（含重启）恒 ERR_CONTENT_ERASED，墓碑无正文指纹、不被 GC 清理；Browser 走 WAL 无半态。
18. 全量 vitest、双 tsc、全部既有 verify-m3 脚本全绿、bundle 双跑零 diff、改动文件纯 LF、git diff --check 干净；hardDelete 仍 BLOCKED、无新 IPC、无运行时 Browser redaction。

## 11. 裁决记录（Q1–Q5）

- **Q1（改判通过）**：changed 批次 generation +1、next_event_seq +N；no-op 批次均不推进。
- **Q2（有条件通过）**：维持一目标一条 body_redacted；RedactionEventLink 双 target 改可空 + 至少一个非空；target_link_id 冻结为原 event_id；Schema 在首个生产者前修改。
- **Q3（通过）**：omitted_by_export 不转 redacted，target_omitted 跳过，两态永不互转。
- **Q4（通过）**：原语不碰激活归档；receipt 恒带 legacy_archive_still_contains:true；D3b 未吊销 DEK/重密封前不得签发全域擦除成功回执。
- **Q5（通过，含补充限制）**：不新增持久台账；redaction_id 仅调用期关联；重放保证不重复擦/不重复追加/不重复推进，不保证复现首次回执；changed 原子提交、no-op 重放零推进。
- **平台裁决**：JsonFile 唯一生产实现；Memory 测试替身；Browser redaction 后置到 Web 激活/密钥立法后，4-2 不实现 Browser WAL redaction。

## 12. 与 D3b 的接口契约（预告，不在本片实现）

- D3b 协调器：读 ErasureRequest（cutoff_event_seq 排他、cutoff_generation 排他）→ 分别规划对象当前态擦除、事件三层 redaction（本原语）、命令墓碑（markCommandErased）、导出/备份/归档/隔离区闭包 → DEK 吊销或重密封 → 生成独立 ErasureReceipt（HMAC/覆盖凭证值只进 Receipt，不进永久信封）。
- 本原语 RedactionEventLink.erasure_request_ref / credential_alg_version 为 D3b 预留，本片恒 null。
- Web redaction 与 Web 激活密钥方案（口令派生密钥 / WebCrypto+IndexedDB CryptoKey / 用户自持恢复密钥，三选一）一同后置。
- RequestErasure UI、全域擦除覆盖矩阵、备份保留期传播、工厂重置均不在本片。
