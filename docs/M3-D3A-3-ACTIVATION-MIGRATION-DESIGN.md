# M3·D3a-3 事件三层激活（历史物理迁移与激活边界）—— 设计方案 v0.2.1（已签认 b585380）

> 状态：**v0.2.1 已于 b585380 正式签认（Q1–Q5 全确认）**。实现按 §10 六片推进，一片一验收。
> **D3a-3-0（ledger_mode 五态只读识别）第三轮 final closeout 完成并停等封板验收（2026-09-13）**：前两轮（5dfb82e→562f15e→fef0f3a）已实现纯解析器五态、封闭 reason_codes/diagnostics、完整激活元组全有或全无、真实后端只读采集、shadowBackfilled 黏滞修复、journal 身份一致性与 inline/triple header 拆分。**第三轮只补两个适配器层 P0（不改架构）**：① **activation journal 原文严格 Schema 化**——新增文件/Web 共用的 `parseActivationJournalEvidence(raw, 'file'|'web')`：固定信封版本 `ACTIVATION_JOURNAL_ENVELOPE_VERSION=1`（文件端 `{version:1,data}`、Web 端 `{v:1,data}`，独立于业务文件包装版本 2），外层与 data 内层都 `.strict()`，phase 仅 prepared/committed、activation_id 必须非空；无信封、错误版本、外层/内层未知字段、非法 phase、缺/空/非字符串 ID、JSON 损坏全部 → malformed/`activation_journal_unreadable`，两后端禁止再手工摘字段或宽松脱信封，坏 journal 只读不改不删；② **旧时间字段不得补齐新激活元组**——两后端分别保存 `legacy_activated_at`（旧 `dual_body_activated_at`，只参与"存在激活声明"）与 `activated_at`（只认同名新字段，删除 `?? dual_body_activated_at` 回退），旧字段存在但新 `activated_at` 缺失时仍判 `activation_tuple_incomplete`，绝不能构成完整 triple 声明。测试：纯函数 49 + 文件端 28 + Web 14（定向 91 全绿），全量 vitest 694/50，15 个 verify 全绿（d3a-3-0 扩为 11 组断言），bundle 43667915…/508325 双跑零漂移。仍不迁移、不写 ledger_mode 非空值、不生成 activation_id、不建 manifest/staging、不改写入语义；下一片 D3a-3-1 待本片封板后启动。
> 术语：envelope/link/body 为**三层**，旧称"双体/dual"仅在引用既有字段名时保留。
> **D3a-3-1（语义投影/身份物化两阶段、六类 blocking quarantine、三计数、激活边界纯函数）实现完成并停等验收（2026-09-13，基于 47571f9）**：① event-registry 抽出 `projectLegacyEventSemantics`（只决定 family/linkKind/bodyKind/字段归属/disposition，**不生成 event_id/audit_token/body_id/seq、不读时钟不随机**），内部 `assembleTripleFromSemantics` 统一过三层严格 Schema；运行期 projectLegacyEvent/Draft 改为"语义+运行期身份"组合，对外行为零变化（原 48 测试全绿）。② 新增 schema/event-activation.ts：确定性命名 UUID `deriveNameBasedUuid`（冻结命名空间 `LEGACY_MIGRATION_ID_NAMESPACE=9f1c3b7a-…`，刻意区别 import-triple omitted 命名空间，sha256 截断+v5 形状，无新依赖）；IdentityContext 三判别 **first_cutover{migration_id}/backfill{activation_id,legacy_event_id 必须等于语义旧 ID}/promote_shadow{existing}**（后者先 validateTripleConsistency 再逐条闭合校验，身份零改动、禁止重排序号，违例 ERR_EVENT_CORRUPT/ERR_INVALID_STATE）；`materializeEventIdentity`/`assignTripleSequence`（draft→正式只改序号、禁止二次分配）；**六类 QUARANTINE_REASON_CODES 全部 blocking、canUserAcceptQuarantine 恒 false**（unknown_event_type/undeterminable_family/duplicate_event_id/physical_order_break/governance_semantics_unrecognizable/unsafe_envelope）；`projectLegacySemanticsBatch` 物理顺序=数组位置、批内旧 ID 去重、expected/actual 分 envelopes/links/content_bodies + quarantined/blocking/undecidable 三计数；`materializeSemanticsBatch`/`countMaterializedTriples`；`buildActivationBoundary({generation,next_event_seq})` → generation+1 / next_event_seq 严格排他（延续 D3a-2 cutoff off-by-one 教训，非负安全整数上限）。③ kernel-main-entry 显式登记导出；新增 verify-m3-d3a-3-1.cjs（11 组命令级断言，经 bundle 验证）。证据：新增 event-activation.test.ts 29 测试、全量 vitest **723/51**、双 tsc 零错误、**16 个 verify-m3 全绿**、bundle DD5184C0…/524698 双跑零漂移、main.cjs 语法 OK。**本片仍不落盘、不迁移、不写 journal/manifest/staging、不写 ledger_mode、不激活、不改事件写入路径、不碰 D2 finalize 与 main.cjs/preload，hardDelete 继续 BLOCKED。**
> 上游：D3a-2 已正式封板（f78083b 验收通过；vitest 603/47 files、14 个 verify-m3 全绿、bundle 502CBE88…/481590）。
> 下游：D3a-4 在 D3a-3 验收后启动。hardDelete 全程 BLOCKED。

---

## 0. 差异表

### 0.1 v0.2 → v0.2.1（本轮收口，短表）
| # | v0.2 表述 | v0.2.1 收口 | 来源 |
| --- | --- | --- | --- |
| 1 | "A/B 同输入逐字节相同"与"B 保留既有随机身份"互相矛盾 | 唯一实现拆为**语义投影** projectLegacyEventSemantics（无身份）+**身份物化** materializeEventIdentity(IdentityContext) 两阶段；A/B 只保证语义结果相同，身份随 IdentityContext 决定（§4） | P0-1 |
| 2 | 3-3A 出口可到"待激活/激活态"，与 3-4 形成两条激活路径 | 3-3A/3-3B **只准备 shadow/staging 不激活**；**3-4 是唯一激活提交器**；未来 D2 直切 format2 也必须调同一协调器（§9、§10） | P0-2 |
| 3 | 三端"同语义默认加密"旧内联归档 | Web 无 safeStorage：**Electron/file 可完整激活并加密归档；纯 Web 本阶段停在 inline_with_validated_shadow**，密钥方案另立，禁止密文与解密密钥同放 localStorage（§8.2、§11） | P0-3 |
| 4 | 逐事件 MigrationProvenanceRecord 永久保留 ID 映射与 source_checksum | 拆为**永久最小 ActivationReceipt**（聚合计数、无逐事件映射/正文校验）+**可擦加密 MigrationProvenanceBody**（映射/legacy_index/checksum/quarantine，入 D3b 闭包）；SHA-256 仅迁移期完整性检查、非真实性证明（§6.3） | P0-4 |
| 5 | B 类补建路径与 mode 事实源未明确 | 补建走**专用 offline activation reader**（读冻结原始文件、不走正常业务 adapter、只写 staging）；activation_id 在 staging 前持久化；**ledger_mode 以 storage-meta + activation journal 为唯一事实源**，文件头只是一致性副本，不一致即 recovery_required（§9.4） | P1 |
| 6 | legacy archive 可被 full_audit 导出 | 普通 portable/full_audit **只导当前三层权威**；legacy archive 仅独立"迁移恢复导出"（额外授权+风险提示），D3a-4/D3b 后不得作正文恢复来源，D3b 必须处理 archive 或吊销 DEK（§8.3） | 归档收紧 |

### 0.2 v0.1 → v0.2（保留备查）
五态 ledger_model 合法化影子并行态；B 类原样晋升不重生成身份；双维激活边界；运行时就绪闸门；旧内联在线隔离；quarantine 六类 blocking；A/B 共用唯一投影器；切片改六片并拆 A/B；术语正名事件三层激活。

### 0.3 v0.2.1 实现期第二轮加固（D3a-3-0 final-invariant-fix，不改设计版本）
| # | 加固点 | 冻结口径 | 落点 |
| --- | --- | --- | --- |
| 1 | activation journal 身份绑定 | prepared/committed 都必须携带非空 activation_id（staging 前持久化、崩溃重跑身份不变的前置条件）；缺失/空值 fail-closed（封闭码 `activation_journal_identity_missing`）；malformed 判定与 Web/memory 平台禁入门优先于身份检查；committed 时 journal.activation_id 必须严格等于 meta.activation_id，不一致 → META_JOURNAL_CONFLICT，差异细节只进 diagnostics 不进 reason_codes | §9.4、3-0 解析器 |
| 2 | inline_header / triple_header 拆分 | 一致性副本分两类：**inline_header**=在线内联账本头（inline/shadow 态核对）；**triple_header**=仍在线的三层权威清单头（event-envelopes.json / gp:event-erasable 信封层显式 ledger_format_version，triple/committed 收敛态核对，必须为 2）。内联迁出后 triple 声明下 triple_header 缺失 → `triple_claim_but_triple_header_not_v2`；`{version:2}/{v:2}` 只是文件包装版本，严禁当作 ledger 格式版本；无激活声明但 triple_header=2 → HEADER_V2_WITHOUT_ACTIVATION | §9.4、3-0 解析器与两后端只读采集 |
| 3 | 登记为 D3a-3-2 的 P0（3-0 **只登记不实现**） | 三层原生写入完成前，activating / recovery_required / triple_authoritative 一律禁止走旧内联写入路径；旧 buildMeta 不得清空已存在的激活元组，也不得重新创建在线 event-ledger（否则一次普通 flush 就可能清掉激活元组或复活内联桶） | §7.2、§10 D3a-3-2 |

### 0.4 v0.2.1 实现期第三轮 final closeout（D3a-3-0，不改设计版本）
| # | 收口点 | 冻结口径 | 落点 |
| --- | --- | --- | --- |
| 1 | activation journal 原文严格信封 | 文件/Web 共用 `parseActivationJournalEvidence(raw, wrapper)`：固定信封版本 `ACTIVATION_JOURNAL_ENVELOPE_VERSION=1`（文件 `{version:1,data}`、Web `{v:1,data}`，与业务文件包装版本 2 无关）；外层与 data 内层都 `.strict()`；phase 仅 prepared/committed、activation_id 非空字符串。无信封、版本错、外层/内层未知字段、非法 phase、缺/空/非字符串 ID 全部 malformed → `activation_journal_unreadable`；两后端禁止手工摘字段、禁止 `parsed.data ?? parsed` 宽松脱信封；坏 journal 只读不改不删。注：缺 id 在**信封解析层**即 malformed（UNREADABLE），纯解析器对直接构造的 `{phase,activation_id:null}` 证据仍保留 JOURNAL_IDENTITY_MISSING 作为纵深防御 | §9.4、3-0 解析器与两后端 |
| 2 | 旧时间字段不得补齐新激活元组 | `dual_body_activated_at`（旧）与 `activated_at`（新完整元组）在两后端分别读取、分别保存（`legacy_activated_at` vs `activated_at`）；旧字段只进入 anyActivationField"存在激活声明"判断，**绝不**使 activationTupleComplete 成立；新 `activated_at` 缺失、仅旧字段存在时 → `activation_tuple_incomplete`，全有或全无不做宽松兼容 | §6.1、3-0 两后端 |

## 1. 本片要解决什么

1. 把"内联权威 + 三层影子并行"的真实当前态显式建模为合法状态机；
2. 在不破坏已持久化三层身份的前提下让三层成为唯一运行权威，旧内联退出在线命名空间；
3. 用 generation + event seq 双维边界划出不可变性生效点，激活后正式信封永不可改。

## 2. 范围与红线

**范围内**：file/Electron 与 Web 的状态识别、三层读写与 WAL；A 类 D2 cutover 首次产三层；B 类已落位库校验晋升/补建；消费/写入就绪闸；file 端完整激活与加密归档（Web 本阶段不激活，见 §8.2）。
**范围外**：D3a-4 redaction primitive；真实擦除/ErasureReceipt/HMAC（D3b）；hardDelete BLOCKED；不新增 renderer 迁移 IPC/公共 API；不重放重建当前态、不按时间戳重排、不做两库合并；不做 quarantined_legacy_event 信封；**不做 Web 激活密钥体系（另立设计）**。

## 3. ledger_mode 状态模型

### 3.1 五态
| ledger_mode | 内联账本 | 三层桶 | 激活代 | 运行权威 |
| --- | --- | --- | --- | --- |
| `inline_only` | 在线权威 | 无 | null | 内联 |
| `inline_with_validated_shadow` | 在线权威 | 并行影子、逐条闭合 | null | 内联（**当前自用库与本阶段 Web 的正常态**） |
| `activating` | 冻结只读 | staging 中 | 未提交 | 维护态停业务写 |
| `triple_authoritative` | 已迁出在线（加密归档） | 唯一权威 | 非空 | 三层（**本阶段仅 Electron/file 可达**） |
| `recovery_required` | — | — | — | 拒绝业务读写，不猜测不自动续跑 |

`ledger_format_version` 只表磁盘格式（1 内联/2 三层），不单独决定权威；"format1 磁盘 + 已校验影子"合法。非法仅限：影子校验不闭合、激活代非空却缺三层、activating 凭证无法收敛、triple 权威下在线仍残留可写内联桶。

### 3.2 合法转移
```
inline_only → inline_with_validated_shadow（影子回填，D3a-1 已具备）
inline_with_validated_shadow → activating（就绪闸通过后）
activating → triple_authoritative（3-4 单事务提交 + 受控重启验证；仅 file/Electron）
activating → recovery_required（阶段失败/崩溃且无法收敛）
recovery_required → activating（收敛续做）或 inline_with_validated_shadow（干净回退）
triple_authoritative 为终态，不回内联权威（回退=新补偿事务）
```

## 4. 唯一实现：语义投影与身份物化两阶段（P0-1）

### 4.1 拆分（仍是一个 kernel 实现，经 vendor 供 CJS 调用）
**阶段一 `projectLegacyEventSemantics(oldEvent, registry)`**——只产出与身份无关的规范化语义：
- event family、link 类型（七支判别）、body_kind、字段归属（哪些进信封/关联体/内容体）、disposition（envelope_only/link_only/envelope+link/full/quarantined）、blocking 原因；
- **不生成** event_id、audit_token、body_id、ledger_seq、occurred_at 之外的任何新身份；occurred_at 取旧事件时间原值，不新造。

**阶段二 `materializeEventIdentity(semantic, identityContext)`**——身份只由显式 IdentityContext 决定：
- **A 类（首次 cutover）**：`{kind:'first_cutover', migration_id}`，envelope id = uuidv5(`migration_id:legacy_event_id`)，audit/body = uuidv5(`…:audit|body`)，命名空间用已冻结 V5_NS `9f1c3b7a…05162`（禁止与 omitted 命名空间 `6f1d8b34-…` 混用）；
  - **RFC4122 v5 唯一实现（D3a-3-1 hardening 冻结）**：uuidv5 必须是标准 RFC4122（namespace UUID 16 字节 + UTF-8 name 经 **SHA-1** 取前 16 字节置 version/variant 位），纯 TS 实现于 `packages/kernel/src/schema/name-uuid.ts`，同步跨 Node/Web、无平台 crypto 依赖；D2 `electron/lib/migration/finalize-cutover.cjs` 删除本地 SHA-1 算法，经 vendor bundle 复用同一实现（同 ns+name 与 D2 既有 target ID 逐字节一致，由 verify-m3-d3a-3-1 第 9 组与 verify-m3-d2-5/d2-6 锁定）；禁止任何"SHA-256 截断后置 v5 位"的外形 v5，禁止第二套算法；
- **B 类·已有影子**：`{kind:'promote_shadow', existingTriple}`，**完全复用**既有 event_id/audit_token/body_id/ledger_seq，函数体内不得重新分配；
- **B 类·缺失补建**：`{kind:'backfill', activation_id, legacy_event_id}`，用**已持久化的 activation_id + legacy_event_id** 确定性派生；
- **禁止**用文件路径、机器名、当前时间充当稳定命名空间（否则崩溃重跑身份不一致）。

### 4.2 契约测试口径（替换 v0.2"逐字节同果"的矛盾表述）
1. 相同旧事件输入 → **语义投影结果逐字节相同**（A/B 路径、TS/CJS 一致）；
2. 相同输入 + **相同 IdentityContext** → 完整三层逐字节相同；
3. B 类已有影子晋升前后身份逐字节不变；**promote_shadow 必须用旧事件重投语义、复用既有身份重组 expected triple，对信封/关联体/内容体全部非身份字段做 canonical 深比较（白名单制，允许差异集为空）**——即使攻击者篡改正文并同步重算 body.content_sha256，也必须 ERR_EVENT_CORRUPT 阻断，不能只比 family/has 标记/支系；
4. **不再要求** A 类派生 ID 与 B 类历史随机影子 ID 相同；
5. A/B 只允许调用这一个实现，legacy-convert/finalize-cutover 不得复制投影或身份规则；
6. **三计数跨阶段（hardening P1）**：投影层只产出 expected（ProjectionCounts 无 actual_*），actual 只能由 countMaterializedTriples 从物化后的真实 triples 计算，materializationGateReport/assertMaterializationGate 统一对比，缺 link/body/信封即 ERR_EVENT_CORRUPT；禁止在投影阶段把 actual 提前填成 expected 形成恒等式。

### 4.3 quarantine（六类 blocking 不放松）
未知 event_type／无法确定 family／重复 event_id／物理顺序断裂／治理授权语义不可识别／无法建立安全信封——一律 **blocking**，用户接受也不放行；user-accepted 仅限不影响身份/顺序/授权/擦除范围的展示性缺损，原件加密隔离。不实现 quarantined_legacy_event 信封。

### 4.4 历史纪律
不重放重建当前态；不按时间戳重排（旁存 legacy_event_id/legacy_index）；旧正文不进永久信封，落 legacy_inline 内容体。

## 5. A/B 两条准备路线（只准备，不激活）

### 5.1 A 类（3-3A）｜D2 cutover 首次生成
- 输入为 D2 `prepareLegacyEvents` 的 live+archive；阶段一投影、阶段二按 first_cutover 物化身份；
- body content_sha256 与 D2 archive body_sha256 逐条对账，不符即 blocking；
- **产出仅为 shadow/staging 三层与校验结果**：不写激活代、不迁在线内联桶、不切 ledger_mode；是否激活统一交给 3-4（即便未来希望 cutover 一步到 format2，也由 cutover 流程调用同一个 3-4 协调器，禁止在 finalize-cutover 内复制第二套激活逻辑）。

### 5.2 B 类（3-3B）｜已落位库校验、晋升与补建
1. 逐条校验内联账本与三层影子闭合（数量/物理序/id 对应/哈希）；
2. 合法影子标记"待原样晋升"，**身份零改动**（promote_shadow）；
3. 仅确认缺失项在 staging 补建（backfill，身份来自已持久化 activation_id）；
4. 同 id 内容冲突 → blocking，不静默重投影覆盖。
- **同样不激活**：只产 staging 与晋升/补建/冲突清单。

## 6. 双维激活边界与凭证拆分（P0-3、P0-4）

### 6.1 双维排他边界（统一纯函数，防 off-by-one）
`buildActivationBoundary(ledgerHead) → {activation_generation_exclusive: head.generation + 1, activation_event_seq_exclusive: head.next_event_seq}`，带非负整数与 MAX_SAFE_INTEGER 上限保护；语义：激活前事件 ⇔ `ledger_seq < event 边界`，激活前提交 ⇔ `generation < generation 边界`。配套存 activated_at、activation_id、receipt_ref；激活代一次写入不可改、不可二次激活。

### 6.2 activation_id 的持久化时机
activation_id 在 **staging 开始前**生成并持久化进 activation journal（§9.4），保证崩溃重跑时 B 类补建身份完全一致；不允许在提交瞬间才随机生成。

### 6.3 凭证与溯源拆两层（替换 v0.2 的逐事件永久 provenance）
**永久最小 ActivationReceipt（治理域，可长期保留）**：
`activation_id / activated_at / transform_version / ledger_mode 结果 / 三计数聚合计数(expected/actual/quarantined/blocking) / 状态 / receipt_ref`；
**不含**逐事件 legacy↔target 映射、不含 legacy_index、**不含任何正文 checksum**。

**可擦 MigrationProvenanceBody（加密、可擦除）**：
逐事件 `legacy_event_id↔target_event_id` 映射、legacy_index、source checksum、quarantine 细节；加密保存，**纳入 D3b 擦除闭包与备份传播**，擦除后 ActivationReceipt 的聚合计数仍成立但无法重建逐条关系。
- 普通 SHA-256 在本片只作**迁移期完整性检查**，文档/注释不得称为防篡改或真实性证明（真实性/HMAC 留 D3b）；
- 溯源正文同样不进永久最小信封。

## 7. 运行时就绪闸门（D3a-3-2，未过闸禁止激活）

### 7.1 getAllEvents() 事实源消费方（代码盘点，逐个切换）
| # | 位置 | 切换目标 |
| --- | --- | --- |
| 1 | `kernel.ts:225` rebuildProposals | 读权威 ProposalRecord，事件仅审计，body 被擦不影响当前态 |
| 2 | `kernel.ts:330 getHistory` + `components/ObjectHistory.tsx:38` | UI 接 getObjectHistoryTriples，无三层后端才回退 |
| 3 | `kernel.ts:1182/1318` 内联 fallback | triple 权威下删除 fallback、缺三层 fail-closed；shadow/inline 态保留 |
| 4 | `main.cjs:1225` gp:data:session 投影 | 改三层最小信封视图，不把完整 LedgerEvent 当长期权威 |
| 5 | `electron/lib/migration/legacy-audit.cjs:190` | 按 ledger_mode 显式选源，不笼统调用 |
| 6 | `apps/web/src/lib/kernel-context.tsx:148` 幂等键对账 | 改读幂等索引/回执台账，不扫全事件 |
| 7 | 3-2 期间全仓再扫 `getAllEvents(` 逐登记 | 激活前清零"运行事实源"调用 |

### 7.2 写入切换与静态门
- 新事件：builder 临时构造 LedgerEvent → Registry 主进程内语义投影+身份物化 → triple 权威态只持久化三层、不追加在线内联；shadow 态维持并行写现状；
- **【D3a-3-2 P0，3-0 登记不实现】非稳态写入封锁**：在三层原生写入完成前，ledger_mode 为 activating / recovery_required / triple_authoritative 时一律禁止走旧内联写入路径（普通 commitDomain/appendEvent/flush 必须拒绝或走明确的恢复协调器）；旧 buildMeta 不得把已存在的激活元组字段清空回 null，也不得在在线命名空间重新创建 event-ledger.json / gp:event-ledger。静态门需扫描确认这三条；
- verify-m3-d3a-3 静态扫描门：triple 权威路径禁止 getAllEvents() 为事实源（白名单：存储实现自身、激活/迁移模块、测试、显式归档读取）；未过闸激活入口拒绝并列未完成项。

## 8. 旧内联账本隔离与平台分层（P0-3 + 归档收紧）

### 8.1 Electron/file（可完整激活）
激活同事务（权威切换与在线隔离不可拆两步）：
1. 标 non-authoritative，从 `event-ledger.json` 在线位迁出到隔离 `legacy-event-archive`；
2. 随机 DEK + 认证加密，DEK 由 safeStorage 包装、独立 backup_id/密钥引用，D3b 可吊销 DEK 实现不可恢复；
3. Kernel/搜索/AI/普通 UI/普通导出默认不可读；format2 loader 绝不加载为运行事件；
4. 物理删除后置为独立步骤。

### 8.2 纯 Web/BrowserStorage（本阶段不激活）
- BrowserStorage 没有 safeStorage，**本阶段只实现状态识别、三层读写与 WAL，停在 `inline_with_validated_shadow`**，不得声称已安全激活、不得写 triple_authoritative；
- Web 激活需先单独立法选密钥方案：用户口令派生密钥／WebCrypto + IndexedDB 存不可导出 CryptoKey／用户自持恢复密钥，三选一并补恢复与擦除语义；
- **严禁**把解密密钥与密文一起明文放进 localStorage；
- 验收矩阵不要求 Web 伪装完成"safeStorage 等价加密"或在线隔离激活；Web 的激活相关代码路径在本阶段应显式返回"未支持/需密钥方案"。

### 8.3 legacy archive 导出边界（再收紧）
- 普通 **portable 与 full_audit 都只导出当前三层权威数据**，不自动并入 legacy archive；
- legacy archive 仅提供独立的**「迁移恢复导出」**：单独入口、额外明确授权与敏感风险提示；
- D3a-4/D3b 之后，它**不得**作为正文恢复来源（不能用旧归档把已 redacted 的 body 补回来）；
- D3b 擦除必须覆盖 archive（处理密文或吊销对应 DEK）。

## 9. 激活协调器（3-4 唯一提交器）、离线修复与事实源（P0-2、P1）

### 9.1 3-3A/3-3B 与 3-4 的职责冻结
- 3-3A/3-3B：**只**生成并校验 shadow/staging、出清单，**不**写 ledger_mode=triple_authoritative、不写激活代、不迁在线桶、不要求重启；
- **3-4 是唯一允许执行下列动作的协调器**：写 triple_authoritative、写双维边界、写 ActivationReceipt、迁出并加密隔离旧内联、要求受控重启。任何路径（含未来 D2 直切）要进入 triple 权威都必须调它，禁止第二套激活器。

### 9.2 激活流程（对齐 D2 会话冻结纪律）
就绪闸过 → 只读预检（三计数/blocking/加密备份/历史 Key 硬门；Web 直接在预检被告知"不支持激活"）→ 用户确认 → activating+inline_frozen（全窗口停写、不排队业务写）→ 冻结态最终清单（A 首次投影/B 闭合晋升补建）→ staging 全量校验 → **3-4 单事务**完成 §9.1 动作 → 当前会话保持维护态不开始 triple 业务写 → 受控重启 → 新会话验证（凭证/文件头/三层闭合/seq·generation 接续/旧桶在线不可读）全过才恢复业务写，任一不一致 recovery_required。

### 9.3 崩溃恢复与回滚
按 activation journal 收敛：committed 且全一致→收敛待重启确认；缺任一→清 staging 回 inline_with_validated_shadow（在线内联从未被改）；只收敛/回滚不自动重跑，重激活需用户再确认；硬验收含逐阶段杀进程 + 销毁适配器/重建/重载。triple 之后无"无损一键回内联"，回退是新补偿事务。

### 9.4 离线修复入口与 ledger_mode 唯一事实源（P1）
- 正常 JsonFileStorage/BrowserStorage 加载对缺失影子已 fail-closed，因此 B 类补建**不能**借正常业务 adapter（它可能构造不出来）；由专用 **offline activation reader** 读取冻结后的原始文件，修复只写 staging，验证完成前不碰正式桶；
- **ledger_mode 唯一事实源 = storage-meta + activation journal**；两类文件头都只作一致性副本，两者不一致 → recovery_required，不允许各自决定模式：
  - **inline_header**：在线内联账本头（event-ledger.json / gp:event-ledger 的显式 ledger_format_version），inline_only / validated_shadow 态核对；
  - **triple_header**：仍在线的三层权威清单头（event-envelopes.json / gp:event-erasable 信封层显式 ledger_format_version），triple_authoritative / committed 收敛态核对，必须为 2；内联桶迁出后 inline_header 自然消失，由 triple_header 承担副本职责；
  - `{version:2}/{v:2}` 是文件包装版本，**不是** ledger 格式版本，任何读取器都不得采信；
- activation journal 记录阶段状态、activation_id、各文件校验和、prepared/committed（沿用 D2 tmp/fsync/rename 崩溃矩阵）；**磁盘/存储原文使用固定严格信封**（D3a-3-0 第三轮收口）：文件端 `{version:1,data:{phase,activation_id}}`、Web 端 `{v:1,data:{phase,activation_id}}`，信封版本常量 `ACTIVATION_JOURNAL_ENVELOPE_VERSION=1`（独立于业务文件包装版本 2），外层与 data 内层都 `.strict()`，由文件/Web 共用的 `parseActivationJournalEvidence` 唯一解析；无信封、错误版本、未知字段、非法 phase、缺/空 ID、JSON 损坏一律 malformed（`activation_journal_unreadable`），适配器层禁止手工摘字段或宽松脱信封，坏 journal 只读不改不删。**prepared/committed 都必须携带非空 activation_id**（在信封解析层缺失即 malformed；纯解析器对直接构造的缺 id 证据保留 `activation_journal_identity_missing` 纵深防御），committed 时 journal.activation_id 必须严格等于 meta.activation_id（不一致 META_JOURNAL_CONFLICT，差异只进 diagnostics）。
- **新激活元组字段与旧字段分槽读取**（D3a-3-0 第三轮收口）：`activated_at`（新完整元组）只认同名新字段；旧 `dual_body_activated_at` 只进入"存在激活声明"判断（anyActivationField），**绝不**回退补齐 `activated_at`、不使 activationTupleComplete 成立；两后端分别保存 `legacy_activated_at` 与 `activated_at`，新字段缺失而旧字段存在时仍判 `activation_tuple_incomplete`。

## 10. 纵切拆分（六片，顺序冻结，一片一验收，不合 master）

| 片 | 内容 | 出口硬门 |
| --- | --- | --- |
| **D3a-3-0** | 五态识别；mode 以 meta+journal 为事实源、文件头为副本；当前 shadow 态识别合法；Web/file 同构识别 | 当前自用库正确识别为 inline_with_validated_shadow；非法混合 fail-closed；识别不改持久数据；format1 零变化 |
| **D3a-3-1** | 语义投影器 + 可注入身份物化器；三计数；blocking 型 quarantine；buildActivationBoundary 纯函数；A/B 语义同源与身份上下文契约夹具 | §4.2 五类契约测试；不落盘 |
| **D3a-3-2** | 七个消费方切换 + 三层原生写入 + 静态扫描门；**结束仍停留 shadow 态不激活**；**另含 3-0 登记的写入封锁 P0（§7.2）：activating/recovery_required/triple_authoritative 禁旧内联写入路径、buildMeta 不清激活元组、不重建在线 event-ledger** | 每消费方前后对照测试；故意留一处事实源时静态门失败；非稳态旧写入路径测试被拒；基线绿 |
| **D3a-3-3A** | A 类：迁移模块调共享两阶段，cutover 产三层 **shadow/staging** 与六组校验，**不激活** | 全新 cutover 产出闭合 shadow；D2 九组 verify 全绿（对象迁移语义不变）；崩溃矩阵；无激活代写入 |
| **D3a-3-3B** | B 类：offline reader 闭合校验、原样晋升清单、缺失 staging 补建（activation_id 持久化）、冲突 blocking，**不激活** | 对自用库 dry-run：既有影子零改动；删一条→补建可对账；改坏一条→blocking；重跑身份不变 |
| **D3a-3-4** | **唯一激活协调器**：单事务 triple 权威+双维边界+Receipt+旧桶在线迁出加密（file）+受控重启+recovery；Web 显式不支持激活；扩 D2-6 全矩阵、新增 verify-m3-d3a-3 | §11 全过；激活后新事件只进三层 seq 接续；在线无内联残留；逐阶段崩溃恢复；bundle 零漂移 |

## 11. 验收矩阵（封板硬门）

1. 当前自用库（shadow 并行）加载/测试/运行零误报损坏；
2. 3-2 后 triple 路径无 getAllEvents() 事实源（静态门+人工清单双确认）；
3. B 类激活对既有 envelope/link/body 身份零字节改动（前后 diff 仅允许补建新增与 Receipt/ProvenanceBody）；
4. A 类 shadow 三计数=Registry 预期、content_sha 与 archive 逐条一致；**相同输入语义投影 A/B 逐字节同、相同 IdentityContext 完整同果、B 既有身份不变**（不要求 A 与历史随机 B 同 ID）；
5. 六类 blocking 无一可被用户接受放行；
6. 双维边界取值来自统一纯函数；激活代一次写入不可二次激活；
7. **file** 激活后在线命名空间无内联、archive 加密默认不可读、loader 不加载；**Web 本阶段无法进入 triple_authoritative（显式拒绝而非假加密）**；新事件三层原生、seq 接 max+1；
8. 物理序保留（legacy_index 复排一致，时间戳乱序不重排）；
9. 逐阶段杀进程 + 销毁重建重载：无半激活、无两事实源、不自动续跑；补建身份崩溃重跑不变；
10. Web WAL 下 shadow 读写原子、journal 即清、配额预检、损坏 fail-closed；
11. 加密备份/历史 Key 硬门不满足时 file 激活入口拒绝；legacy_inline 不进 AI/搜索/投影/普通导出，仅对象历史页与显式授权的迁移恢复导出可达（Q1/Q2）；
12. ActivationReceipt 无逐事件映射与正文 checksum；MigrationProvenanceBody 加密且在擦除矩阵内；普通 full_audit 不含 legacy archive；
13. 全量 vitest + 全部 verify-m3（含 verify-m3-d3a-3、D2 九组回归）+ bundle 双跑零 diff + node --check；preload 无新通道。

## 12. 裁决落位

- **Q1 确认**：legacy_inline 永不进 AI/搜索/成长投影；仅对象历史页或显式授权读取。
- **Q2（按"加密、离线、非权威、独立恢复导出"确认）**：旧内联迁出在线命名空间、加密隔离、non-authoritative；普通导出不含，仅独立迁移恢复导出；D3b 吊销 DEK/处理 archive。
- **Q3 确认**：generation + event_seq 双维排他、统一纯函数。
- **Q4 确认**：3-2 与 3-3 不合并，3-3 拆 3-3A/3-3B，且二者只准备、3-4 唯一激活。
- **Q5 确认（精确化）**：A/B 共享的是**语义投影器 + 可注入身份物化器**这一个实现；共享语义、身份随上下文，不复制代码。

## 13. 风险登记

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| 误判 shadow 并行态为坏 | 高 | 3-0 五态以当前库为夹具，非法判定收窄到不闭合 |
| B 类重投影改写身份 | 高 | 语义/身份两阶段；promote 零改动 + 前后逐字节 diff |
| 出现两套激活器 | 高 | 3-4 唯一提交器，cutover 直切也必须调它 |
| Web 假加密（密钥与密文同放） | 高 | 本阶段 Web 不激活，密钥方案另立，验收不要求 Web 激活 |
| 迁移溯源永久泄露事件关系/低熵指纹 | 中高 | Receipt/ProvenanceBody 拆分，映射与 checksum 加密可擦 |
| 激活后消费方仍读内联 | 高 | 3-2 就绪闸 + 静态门 |
| 旧归档绕过 redaction 复活正文 | 中高 | 普通导出不含、独立恢复导出、D3b 吊销 DEK |
| 正常 adapter fail-closed 导致补建无路 | 中 | offline activation reader 只读冻结原件、只写 staging |
| mode 双事实源分歧 | 中 | meta+journal 为权威、文件头仅副本，不一致 recovery |
| 激活崩溃留两账本 | 高 | journal 状态机 + 受控重启 + 只收敛/回滚 |

---

**v0.2.1 完（含 §0.1 短差异表）。本轮收口后可直接签认，不再起 v0.3；复签前不创建任何 D3a-3 代码。**
