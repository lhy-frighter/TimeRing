# M3·D3a 事件 payload 消费方迁移跟踪表

> 配套 `M3-D3A-EVENT-DUAL-BODY-DESIGN.md` v0.2.1 §0.2。D3a-0 已把"谁在读事件 payload、
> 三层之后从哪里读"固化为可静态扫描的清单。每改一个消费方，就在本表更新状态；
> D3a-1…4 验收时逐项核对，禁止遗留"靠重放可擦正文重建业务当前态"的路径。
>
> 状态：`skeleton`（D3a-0 已建三层投影但未接线）/ `wired`（已改读新源）/
> `removed`（路径删除）。

## 三层之后的读取总原则

- 业务**当前态**：读权威对象 / ProposalRecord / 治理当前态投影，**不从事件 body 重放**。
- 永久最小信封：任何端口可读（只证明"发生过"）。
- 关联体（EventLinkBody）：对象历史、导出审计、迁移/擦除内部端口按对象读取。
- 内容体（EventBody）：仅 ObjectHistoryService（按对象、用户主动）、
  ExportService（full_audit 显式授权）、Migration/Erasure 主进程内部；
  renderer/preload 不存在"按 body_id 通用读正文"通道。

## C1–C8 消费方清单（D3a-0 盘点基线）

| 编号 | 消费方 | 位置（基线） | 现在读什么 | 三层之后的权威来源 | 负责纵切 | 状态 |
|---|---|---|---|---|---|---|
| C1 | rebuildProposals（候选当前态重放） | `packages/kernel/src/kernel.ts:85-121` | proposed/confirmed/rejected/deferred 事件 body 里的 `proposal`、`proposal_id`、`review_after` | **ProposalRecord 独立桶**（唯一候选当前态）；事件只作历史审计，body 被擦也能启动 | D3a-1 | **wired（D3a-1）**：proposals.json 权威桶；桶非空只从 ProposalRecord 重建、不扫事件正文（内容体 redacted 不阻断启动）；桶空回退事件重放保旧语义；propose/confirm/reject/defer 与事件同一 FileTransaction；旧库候选首次裁决时补建记录 |
| C2 | 幂等指纹兜底 checksumOf({object_id,payload}) | `storage/json-file-storage.ts`、`storage/memory-storage.ts`、`apps/web/src/lib/browser-storage.ts` | 用 object_id+payload 算幂等指纹 | 三层落盘后：信封/关联体/内容体分别规范化；**含正文的指纹随内容体可擦**，擦后替换为 erased-command tombstone（无正文指纹），旧键重试返回 ERR_CONTENT_ERASED | D3a-1（文件/内存）、D3a-2（web）、hardening（统一口径） | **wired（D3a-2-hardening）**：新增唯一纯函数 `storage/domain-fingerprint.ts::fingerprintDomainRequest`（upsert/update 按 id 排序、事件走三层投影、候选按裁决字段；排除随机 id/基线 generation/时间/回执/seq），lookup 与 idemStore 五处复用同一结果；三后端 no-op 早返回分支携带 key 时也登记台账（修复"首次无 key、之后带 key 重放永不命中"）；不传显式 fingerprint 跨重启幂等由 memory+json-file+browser 契约测试锁定 |
| C3 | 对象历史面板 | `apps/web/src/components/ObjectHistory.tsx:92-129` | `changed_fields` 字段名 + `reason` 自由文本 | 走 **ObjectHistoryService 端口**按对象读：字段名来自**可擦关联体**（hardening 后原 safe_fields 已全部下沉 LinkBody）；reason 来自内容体，擦除后显示"已擦除"；默认 EventQueryPort 只见信封 | D3a-1 | **部分 wired（D3a-1）**：内核端口 `Kernel.getObjectHistoryTriples`/存储 `getEventTriplesByObject` 已落地（后端不支持返回 null）；**ObjectHistory.tsx UI 接线后置**，redacted link 不匹配对象 |
| C4 | 云端授权判定（倒序扫 governance 事件） | `electron/main.cjs:162-179 authorizeConversationSend` | governance 事件 payload 的 decision/scope/有效期 | **治理当前态投影**（权威治理对象），不扫事件 body；事件仅审计 | D3a-1 | **wired（D3a-1）**：main.cjs 改读 `authorizeCloudSendFromTriples(getEventTriples(),…)`，store 无端口 fail-closed；新建 `services/governance-projection.ts`；**顺带修正潜在缺陷**：同 provider 作用域内后发决定覆盖先发（旧逻辑 skip deny 会找到更早 allow）；line ~1274 `gp:data:state` 内联 governanceEvents 读取**已在 boundary-closeout 切换**：改读 `projectGovernanceCurrentState(getEventTriples())`，返回字段更名 `governanceCurrentState` 并附带 `ledger_head`（不再 getAllEvents().filter(governance)）；`gp:data:session` 的内联事件投影刻意保留（导入存根无内联 payload，不驱动 renderer 投影） |
| C5 | legacy 迁移器 | `electron/lib/migration/legacy-convert.cjs:133-151` | 旧事件拆 live/archive | 改输出三层：信封 live + 关联体 + 内容体（archive 即内容体归宿）；Registry 分别计算 expected envelope/link/body 三计数 | D3a-3 | skeleton |
| C6 | 外观面板"重置" | `apps/web/src/components/AppearancePanel.tsx` | removeItem 各 localStorage 键 | 统一 reset 协调器：补 `gp:event-erasable`、`gp:proposals`、`gp:tx-journal`；**不得先删 journal**（避免固化半事务）；WAL 恢复成功后即清 | D3a-2、hardening | **wired（D3a-2-hardening）**：browser-storage 导出 `GP_BUSINESS_KEYS` 与 `convergeWalBeforeReset()`（prepared 先收敛、损坏在显式重置场景判废，返回 {replayed,discarded}）；growth/all 重置都先收敛再删键，不先删 journal；**clear() 的 after-image 只含业务白名单键、绝不含 journal 自身**（journal 由事务成功后单独 removeItem）；导出区只保留便携按钮，full_audit 公共下载入口已撤（见 hardening P1-3） |
| C7 | mp-storage 只读账本 | `packages/kernel/src/storage/mp-storage.ts:137+` | 只读事件账本 | 同三层语义与 WAL；只读端口默认只见信封 | D3a-2 | **wired（D3a-2）**：构造与 applyRemoteCommit 增量 ingestTriple；只读 `getEventTriples`/`getEventTriplesByObject`；`getProposalRecords` 返回 []、`getProposalRecord` 返回 null（让 Kernel 回退事件重放，不伪造权威桶） |
| C8 | 测试 payload 断言 | `__tests__/kernel.test.ts`、`storage-contract.test.ts`、`storage-transaction.test.ts` 等 | 直接断言旧内联 payload | 随各纵切改写为三层断言（信封无身份关系、关联体/内容体分层）；D3a-0 新增 `event-registry.test.ts` 锁定投影不变量 | D3a-1…4 持续 | wired（D3a-0-hardening 后 48 项：投影/严格输入反例/sentinel/redacted 联合/篡改矩阵/Proposal 白名单） |

## 静态扫描守卫（D3a-1 起补自动化）

1. 全仓搜索 `payload.` / `.payload` 对事件对象的读取点，必须在上表登记，否则阻断合入。
2. `getEventBody`/`getEventsWithRelations`/按 body_id 取正文的函数**不得**出现在
   `apps/web`、`electron/preload*`、renderer IPC 白名单中（preload 静态守卫测试）。
3. Context Compiler、AI 上下文组装、普通搜索索引：静态断言其不 import EventBody 读取端口。
4. `apps/web/src/services` 下 CandidateEnvelope 的 `env.payload` 是渲染层候选信封，
   与账本事件无关（8B 统一迁移到 ProposalRecord/Candidate 权威存储，禁止双写）。

## D3a-0 交付物对照（出口标准）

1. 17 个 EventType 全登记（`imported` 标 reserved 无生产者；`body_redacted` D3a-4 再加枚举）；
2. 七支关联体判别联合全部 `.strict()`，无 extra_refs 等开放字段；
3. 唯一 MinimalEventEnvelope，body_redacted 不另立特殊信封（D3a-4 落地时遵循）；
4. 本表 = 可静态扫描的消费方清单；
5. 读取四端口在设计 §6 冻结，D3a-1/2 落地时补 preload 静态守卫；
6. source_class/事件族/scope/object_type 全封闭枚举或受约束标识符；
7. ProposalRecord 数据域（workspace_candidate）、状态机、擦除覆盖、8B 合流责任已在
   `schema/proposal-record.ts` 与设计 §7.1/§14 明确；
8. tsc=0、vitest 509 passed（event-registry 48 项）。

## D3a-0-hardening 运行时闭合对照（评审 P0-1～P0-5 / P1-1 / P1-2）

- **P0-1 生产投影真 parse**：`projectLegacyEvent` 先过 `parseEventPayloadInput` 严格输入
  Schema，再投影；关联体过 `EventLinkBodySchema.parse`、内容体过 `EventBodySchema.parse`、
  信封过正式/draft Schema；全仓 `as EventLinkBody` 实际断言为 0（仅注释提及）；
  `validateTripleConsistency` 加载时三层重解析并交叉校验 event_id 一致、link_kind↔family、
  登记族一致、has_* 一致。
- **P0-2 present/redacted 判别联合**：新增 `RedactedEventLinkSchema`（只留 link_kind/
  link_status/event_id/event_type/redacted_at/tombstone_token）；EventBody present 必须
  payload 非空 + `content_sha256`（regex）+ redacted_at:null，redacted 时 payload/哈希为
  null；`body_kind='none'` 不再进入真实记录（无正文即 body=null）。
- **P0-3 严格事件 Schema**：新增 `schema/event-payload-schemas.ts`，每种生产 payload 形状
  `.strict()` 先解析再投影；5 个指定反例（created 带 before/after、updated 带 object、
  data_consent 带 outcome、message created 带 scope_ref、exported format/scope 任意文本）
  全部 fail-closed；Registry entry 真带 envelopeSchema/linkSchema/bodySchema 引用。
- **P0-4 信封无开放字典**：删除 `safe_fields`/EnvelopeSafeValue；changed_fields 等原安全
  字段全部下沉可擦关联体；仅 exported/imported/body_redacted 保留严格判别 `audit_metadata`
  （literal/enum，不接受普通 string）；event-layers.ts 中 `z.record` 仅剩内容体 payload。
- **P0-5 ProposalRecord 白名单**：`PromotableGrowthObjectTypeEnum` = 12 类成长对象，
  排除 4 工作空间 + 2 治理类型；`proposed_object` 经对应 ObjectSchema superRefine 校验；
  导出 `validateProposedObject` 供主进程确认时重校验（ERR_PROPOSAL_INVALID_TARGET）。
- **P1-1 null 语义逐事件决定**：删除全局 null 过滤；updated before/after 内显式 null
  （如解除关联）保留；deferred reason:null 由该 splitter 显式判为无内容体。
- **P1-2 正式/draft 信封分型**：`MinimalEventEnvelope.ledger_seq` 必填非负整数；
  staging 走 `UnsequencedEventDraft`/`projectLegacyEventDraft`（ledger_seq:null）。

## D3a-1 接线对照（激活前并行权威 shadow）

- **路线**：D3a-1/2 保留现有内联 event-ledger.json（仍带 payload），同一 FileTransaction
  并行写 `event-envelopes.json`/`event-links.json`/`event-bodies.json`/`proposals.json`；
  旧库（新文件缺失）构造时按内联顺序回填三层投影，加载时逐条 `validateTripleConsistency`
  且信封与内联事件**数量+event_id 按序对齐**，否则 ERR_STORAGE_CORRUPT；物理激活
  （event-ledger 只存信封）留 D3a-3，本片 `dual_body_activation_generation/at` 恒 null。
- **存储可选端口**：web 后端方法可选（typeof 检查 `supportsProposalRecords`），
  MemoryStorage 已实现同构接口使内核单测走权威路径；browser-storage D3a-2 才实现。
- **互操作修正（回归 verify 暴露，属真实生产不兼容而非测试问题）**：
  1. 消息 provenance.source 生产口径是 `user/system/model/tool`（domain-conversation），
     两层 Provenance schema（event-payload-schemas、event-layers）枚举已补齐，否则真实
     RecordAssistantResponse 在 ingestTriple 必崩；
  2. D2 finalize-cutover 落位的历史事件 payload 只有 `{migrated_from_legacy,
     legacy_event_id, legacy_index}` 标记，Registry 新增 marker 分支：识别为"仅顶层关系、
     无内容体"（link_kind/family 按 object_type 路由），夹带任何额外字段仍 fail-closed；
  3. `validateTripleConsistency` 的静态登记族比较对 created/updated 跨域路由事件豁免
     （inputSchema==='routed'），其族一致性以 link_kind→family 校验为准，否则工作空间
     对象事件每次重载都误判 ERR_EVENT_CORRUPT。
- **新增验证**：`__tests__/dual-body-storage.test.ts` 13 例、`scripts/verify-m3-d3a-1.cjs`
  7 组断言；13 个 verify-m3 脚本全绿；vitest 522 passed。

## D3a-2 接线对照（Web WAL / 三后端对齐 / 导出导入 v4）

- **路线延续 shadow**：内联 `gp:event-ledger` 保留；web 端三层合并为单键
  `gp:event-erasable`（{envelopes,links,bodies}），候选桶 `gp:proposals`，WAL 键
  `gp:tx-journal`；物理激活仍留 D3a-3，`dual_body_activation_*` 恒 null，
  `gp:data:state` 仍读内联。
- **WAL 能力边界（如实标注）**：localStorage 没有 fsync，WAL 只提供**键级崩溃收敛**
  （prepared journal → 逐键 full-value overwrite；构造时幂等重放后立即清 journal；
  中途失败重放收敛、永不半态；journal 损坏 fail-closed ERR_STORAGE_CORRUPT），
  **不等同文件端 fsync 级耐久**；写前做配额预检（MAX_TXN_CHARS=4_000_000），
  超限 ERR_PAYLOAD_TOO_LARGE 且旧状态不动；journal 含 after-image，属敏感正文副本，
  不进导出/备份、恢复成功即清、纳入重置与未来擦除矩阵。
- **三后端对齐**：memory 端补 `projectedFingerprint`（C2 与文件端同口径）；
  browser 端实现三层加载（erasable 缺失按内联回填；存在则数量+按序 event_id 对齐+
  逐条 validateTripleConsistency，否则 ERR_STORAGE_CORRUPT）、候选桶第三参落盘、
  markCommandErased 墓碑重载；mp-storage 只读三层端口 + 候选空回退。
- **导出 v4 两档**（`Kernel.exportAll({mode})`，schema_version=4）：
  - `portable`（默认）：growth/workspace/governance 当前态 + 信封 + 关联体 +
    ProposalRecord，**不含事件内容体**（不重复导出正文）；
  - `full_audit`：额外携带 present 内容体（redacted 只导出墓碑 payload=null），
    UI 触发需敏感提示；
  - exported 事件 `format` 枚举仍为 json/markdown，档位由新登记的严格字段
    `export_mode: portable|full_audit` 表达（不发明 format 枚举值）。
- **导入**（`Kernel.importFromExport`，仅内核方法+测试，**界面入口后置**）：
  v1 raw_materials（数组/对象兼容）、v2-v3 三分区+内联 event_ledger（经
  `projectLegacyEvent` 投影为三层；boundary-closeout 起真实非法 Schema 数据直接抛
  ERR_IMPORT_INVALID，不再计数后继续）；
  **v4 原生接收 EventTriple，不再逆向拼回旧 LedgerEvent（hardening 删除
  reassembleLedgerEvent）**：portable 缺内容体是合法 content_body_omitted、
  link-only 事件原生导入、不做 source_class→旧 Source 伪逆映射（ai 骨架仍 ai）、
  redacted link 落无语义最小墓碑骨架保持信封/内联数量顺序对齐；
  同 ID 同内容 skip、**异内容整包 fail-closed（boundary-closeout：对象/事件/候选任一冲突都在写入前整包拒绝，通用两库合并另立 Merge Plan）**；
  正式 file 目标非空不隐式合并（通用合并另立协议）。
- **新增验证**：`browser-d3a2-wal.test.ts` 7 例、重写 `browser-commit-domain.test.ts`
  5 例（WAL 语义替代旧 catch 回滚语义）、`d3a2-export-import.test.ts` 10 例；
  `scripts/verify-m3-d3a-2.cjs` 8 组断言；D2-0 资产注册表补登三个 file-shadow 键
  （kind=file-shadow-storage，非 legacy 迁移对象）；vitest 540 passed/47 files；
  14 个 verify-m3 脚本全绿；bundle 双跑确定性 SHA256=84B282DF…/446637 字节。
- **遗留缺口（不在本片扩大）**：导入无 UI 入口（AppearancePanel 脚注说明内核已就绪、
  界面后置）；ObjectHistory.tsx UI 接线仍后置（C3）；物理激活/D3a-3、redaction
  primitive/D3a-4 未动；hardDelete 继续 BLOCKED。

## D3a-2-hardening 接线对照（评审 6 P0 + 3 P1）

- **P0-1 WAL prepared 后失败不分叉**：业务键阶段任何异常直接 `enterRecoveryRequired`，
  `assertAlive()` 拦截该实例后续全部读写（ERR_STORAGE_RECOVERY_REQUIRED），不再
  "磁盘可能已收敛、内存强制回旧后继续接收写入"；唯一恢复路径是重新构造（构造时
  收敛 WAL + 重新水合）。journal 写入失败（prepared 前）仍等价事务未开始。
- **P0-2 journal 严格化**：`WalJournalSchema.strict()`——state 仅 literal prepared、
  tx_id 必须 UUID、at datetime、after 值限长、`after_checksum` 必须匹配
  `checksumOf(after)`、after 键必须 ∈ `GP_TRANSACTIONAL_KEYS`（=GP_BUSINESS_KEYS）
  且绝不含 journal 自身；unknown state/键/字段、坏 checksum 全部 fail-closed
  ERR_STORAGE_CORRUPT 且**不删日志**；`convergeWalBeforeReset` 共用同一解析；
  `clear()` after 只含业务键，journal 由事务成功后单独 removeItem。
- **P0-3 v4 原生三层导入**：删除 reassembleLedgerEvent，v4 走
  `schema/import-triple.ts::validateImportTriplePackage` 原生 triples；portable
  缺体 = content_body_omitted（非 parse failure），link-only 对话/治理事件可导入，
  不做 source_class 五值→旧 Source 的伪逆映射。
- **P0-4 整包写入前校验**：event_id/ledger_seq 唯一、link/body 外层键=内部 id、
  无 orphan link/body、每事件至多一个 body、redacted 不得带 payload/hash、
  full_audit 缺声明 body 阻断而 portable 合法；加载三层同样闭合（P1-1）。
- **P0-5 原子导入**：新增 StorageAdapter 可选端口 `commitImportBatch`
  （ImportBatchRequest/Result），预检阶段零写入，单次 materialize 落对象+三层+
  候选并一次 advance；memory 快照回滚、json-file 一次 FileTransaction 全桶、
  browser 一次 commitBuckets；mp-storage **刻意不实现**，Kernel 见端口缺失
  fail-closed（ERR_NOT_MIGRATED / "不支持原子导入批次"）。
- **P0-6 默认指纹统一**：见 C2 行；另修复三后端 no-op 分支不登记台账的连带 bug。
- **P1-2 v4 不序列化 legacy proposals**：`ExportData.proposals` 仅保留 deprecated
  可选字段供 v1-v3 导入兼容，新导出只写 proposal_records（JSON 断言锁定）。
- **P1-3 full_audit 诚实化**：内核保留 full_audit 明文结构与测试能力，但加密导出
  封装完成前撤掉 AppearancePanel 公共下载按钮（exportData 仅 portable），
  preload 静态守卫扩展为无 getEventBody/getEventTriples/redactEvent/fullAuditExport。
- **新增验证**：d3a2-export-import 22 例、browser-d3a2-wal 13 例、
  browser-commit-domain 6 例；verify-m3-d3a-2.cjs 第 5/8 组改写（8 组断言）；
  vitest 559 passed/47 files；14 个 verify-m3 脚本全绿；bundle 双跑确定性
  SHA256=5609D194…/461038 字节、verify-kernel-main 两条 PASS。

## hardening-2 增补（D3a-2-hardening-2，2026-09-10）

- **内容体三态**（C-import）：EventBody 判别联合扩为 present / redacted / omitted_by_export。
  omitted 是 portable 便携导出有意未带正文的占位（无 body_kind/redacted_at、source_schema_version
  =gp-import-omitted-v1），不是擦除；redacted 墓碑必须随 portable 携带。portable 导出固定带 bodies
  数组（present-only 时为空数组）。硬验收=导入落盘→销毁 adapter→同目录重建，三态不混淆、不损坏。
- **导入对齐存根**（C-import）：v4 导入不再生成任何内联骨架 LedgerEvent，导入事件只进三层存储 +
  ImportAlignmentStub 桶（文件端 event-alignment-stubs.json / web gp:event-erasable.stubs / 内存
  stubs Map）；getAllEvents 读不到导入事件；加载闭合要求信封数=inline+stub、stub.seq=信封 seq。
- **源/目标 seq 分离**（C-import）：stub.source_ledger_seq 记来源顺序，目标重新分配 ledger_seq；
  tripleContentEqual 比较时忽略目标 seq；稳定 import_id=canonical 包指纹，同包二次导入零推进。
- **文件端导入内存原子**（C-storage）：commitImportBatch 在 cloneWorkView 上预检，一个 FileTransaction
  成功后一次性交换 live 视图；预检/事务失败内存与磁盘都回导入前（事件冲突/候选冲突/txn 抛错三类
  故障注入测试）。
- **WAL 措辞**（C-storage）：after_checksum 统一为完整性/意外损坏检测，明确不是防篡改凭证，HMAC 留 D3b。
- **recovery 锁收口**（C-storage）：recovery_required 下普通 clear() 也被 assertAlive 拒绝；
  forceResetAfterRecovery 仅 recovery 态可用、仅供经用户确认的重置协调器，不进 preload/IPC（静态守卫）。
- **验证增量**：d3a2-export-import 29 例、browser-d3a2-wal 16 例；vitest 569 passed/47 files；
  14 个 verify-m3 全绿；bundle 双跑确定性 SHA256=09240BFC…/469161 字节。

## boundary-closeout 增补（D3a-2-boundary-closeout，2026-09-11）

- **Kernel 公开导入整包 fail-closed**（C-import）：`Kernel.importFromExport` 对同 event_id 异三层内容、
  对象同 ID 异内容、ProposalRecord 同 ID 异内容一律在写入前抛 ERR_ID_CONFLICT/ERR_IMPORT_INVALID，
  不再 `event_parse_failures += 1; continue` 造成"部分导入"；测试必须经 Kernel 公开路径证明一个冲突时
  同行无辜对象/候选也不落地、generation 不推进。`event_parse_failures/object_conflicts` 字段保留兼容读取，
  新路径不再计数。
- **内容体三态转换状态机**（C-import/C-storage）：唯一纯函数 `classifyBodyTransition`（Kernel 预检 +
  三后端共用）。omitted→present 且信封（除 seq）/link 一致时允许**内容补全**：同一原子事务替换 omitted
  占位、删旧 body_id、重指 bodyEventIndex，不追加信封（events_appended=0），ImportSummary/
  ImportBatchResult 新增 `content_bodies_restored`，补全推进 generation 一次；redacted→present/omitted
  永久拒绝（ERR_CONTENT_ERASED，备份/full_audit 也不复活）；present→omitted 幂等跳过不降级；
  present/omitted→redacted 导入不执行擦除（留 D3b）；其余差异 ERR_ID_CONFLICT。
- **权威账本头 getLedgerHead**（C4/C-storage）：存根不进 getAllEvents，数组长度不再等于账本下一序号；
  三后端新增 `getLedgerHead()→{next_event_seq,last_event_seq,generation}`（从三层信封最大 ledger_seq
  计算，兼容 seq 缺口，空库 {0,null,0}），不进 preload 白名单。RequestErasure 的 cutoff_event_seq/
  cutoff_generation 必须取账本头、缺端口 fail-closed；`gp:data:state` 治理当前态改
  `projectGovernanceCurrentState(getEventTriples())`（字段更名 governanceCurrentState、附带 ledger_head），
  `gp:data:session` 内联投影刻意保留并加注释。
- **验证增量**：d3a2-export-import 44 例（+15）、browser-d3a2-wal 18 例（+2）；vitest 586 passed/47 files；
  verify-m3-d3a-2 扩为 9 组；14 个 verify-m3 全绿；bundle 双跑确定性
  SHA256=C3E47E11…/476797 字节、verify-kernel-main 两条 PASS；kernel/web 双 tsc=0。

## final-invariant-fix 增补（D3a-2-final-invariant-fix，2026-09-12）

- **present→omitted 跳过前三层必须一致**（C-import）：`classifyBodyTransition` 旧逻辑对"本地 present、
  导入 omitted"无条件 skip_downgrade，损坏包可借 omitted 形态篡改 link/永久信封后被静默跳过。现要求
  envelopeEqual（忽略目标 seq）&& linkEqual 才跳过，任一不等即 conflict/ERR_ID_CONFLICT 整包拒绝；
  Kernel 公开路径测试覆盖：三层一致跳过且 generation 不变、篡改 link.object_id 整包拒且旁观者对象不落地、
  篡改信封 audit_token/source_class 整包拒。
- **权威账本头与 seq 分配器加载期闭合**（C-storage）：文件端与 Web 端加载时强制
  `meta.nextEventSeq === max(envelope.ledger_seq)+1`；三层数据已持久化（文件端三层文件任一在或 stubs
  非空；Web 端 gp:event-erasable 在）时 meta 缺失/偏大/偏小一律 ERR_STORAGE_CORRUPT fail-closed，
  禁止按 events.length 回退；只有真正旧内联库（无三层持久数据）才允许从内联投影派生。加载完成后
  CommitState.eventSeqHead、getLedgerHead()、信封 max seq 三方一致；三后端 commitImportBatch 落盘前
  对工作视图做同一闭合断言。文件端注意 flush 总会写空 stubs 桶，空 stubs 不算三层已持久化。硬验收含
  "销毁适配器、同目录/同 localStorage 重新构造"，以及 portable 导入→重建→续写事件 seq 正好接续。
- **cutoff 排他边界冻结**（C4，封板 off-by-one 修正）：`cutoff_event_seq`/`cutoff_generation` 均为排他上界，
  范围内 ⇔ 严格小于 cutoff（D3b 禁止 <=）。取值形态不同：event 切点 = 账本头 `next_event_seq`
  （下一条将分配的号），世代切点 = 账本头 `generation + 1`（generation 是请求前最后一个已存在世代，
  直接传入再用严格小于会漏掉它；+1 后请求自身提交时恰好落在 cutoff 被排除）。两切点统一由纯函数
  `buildErasureCutoffs(ledgerHead)` 冻结，含非负整数与 MAX_SAFE_INTEGER 上限保护；字段名不改名
  （语义等同 *_exclusive），以 `ERASURE_CUTOFF_IS_EXCLUSIVE` 常量、JSDoc、main.cjs 注释和设计文档 §18.3 冻结。
- **验证增量**：d3a2-export-import 53 例（+9）、browser-d3a2-wal 21 例（+3）、domain-erasure
  新增 buildErasureCutoffs 5 例；vitest 603 passed/47 files；verify-m3-d3a-2 第 10 组补世代 +1
  运行时断言；14 个 verify-m3 全绿；bundle 双跑确定性零 diff（SHA256 以提交时为准）、
  verify-kernel-main 两条 PASS；kernel/web 双 tsc=0、main.cjs node --check=0。
