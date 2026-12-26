# M3-D3b 设计：全域擦除协调器、擦除闭包与 ErasureReceipt（v0.2.1，待签认）

- 状态：**v0.2.1，待最终签认；复签前不写任何运行时代码**
- 日期：2026-09-17
- 上游：D3a-4 已封板（6a726e1，PASSED/FROZEN）——事件三层擦除存储原语 `redactEventTriples` 与命令墓碑 `markCommandErased` 已就位；D3a-3-4 已封板（92b4cc7）——triple_authoritative 激活链、双密文归档、archive-keys.json；D2-3 已封板——加密备份 `EncryptedBackupService`（随机 DEK/AEAD/`revokeBackupKey`/`attachErasureCredential`/恢复擦除凭证检查）。
- 下游：D3b 封板后 M3 数据主权主线闭环；8B（ProposalRecord 合流 CandidateEnvelope）、Web 激活密钥立法、真工厂重置协调器、exported→export_generated 正名均不在本片（后者另立小切片）。
- hardDelete：**D3b 各片编码期间继续 BLOCKED；只有 D3b-6 验收矩阵全绿并经用户复签后才解封，且解封仅限 triple_authoritative 文件端**。

## v0.1 → v0.2 差异表

| # | v0.1 | v0.2（按评审卡冻结） |
|---|---|---|
| 1 | hard_delete 允许漏选备份/归档，仅回执提示 | hard_delete=true **强制覆盖全部系统可控副本组**，缺组直接拒绝；子集删除走普通 erasure 语义，禁止"不可恢复"措辞（P0-1） |
| 2 | 归档重密封失败可签 partially_completed 并解锁 | **v1 不签发 partially_completed**：任一已选可控组仍可能恢复目标 → failed + 维护锁不解除，只能 resume/repair；系统外副本是边界声明不是 partial（P0-2） |
| 3 | 备份按 covered_generation < cutoff 筛选；吊销与挂凭证分两次保存 | journal 建立后**禁止新建备份**；无成员清单时 v1 最保守策略=**吊销计划快照中全部 active 备份**；新增**崩溃安全批量吊销**（吊销+挂凭证单次落盘）（P0-3/Q7） |
| 4 | 对象是否在 cutoff 前存在留有问号 | 冻结**权威证据链与 scope drift**：成员资格以三层历史 created 事件 ledger_seq 为准；计划期结构变化 → ERR_ERASURE_SCOPE_DRIFT 重新预览确认（P0-4） |
| 5 | 对象物理删除未处理入向引用 | 规划器产出**入向引用闭包**（解除集合/阻断集合）；引用清洗不得复制目标 ID，走擦除专用最小审计事件（P0-5/Q1） |
| 6 | Receipt 直接存 subject_ref 且 HMAC 输入枚举无处持久保存 | 拆为**永久 ErasureReceipt（无 subject_ref，含随机 scope_commitment）+ safeStorage 密封的 ErasureEvidenceBody**；HMAC 覆盖永久 Receipt + evidence commitment；补密钥生命周期与丢钥稳定状态（P0-6/Q8） |
| 7 | prepared journal 明文存全部目标定位符 | journal 拆**最小严格信封 + 加密 ErasurePlanBody**；补 journal 与请求 processing 状态的**统一提交协议/崩溃恢复矩阵**；abort 仅限 prepared（P0-7/Q2/一致性③） |
| 8 | journal 期间只阻断业务写 | 同时阻断**导出、备份创建、模型/上下文发送等一切数据外发**；协调器持 request_id+phase 绑定的**内部能力票据**，无通用 bypass（Q2） |
| 9 | 范围擦除中无法归属的命令键"保留但报完成" | 默认 **blocking**；或经用户明确确认采用"非治理命令台账全墓碑"保守策略（Q9） |
| 10 | D3b-5 夹带 exported→export_generated 正名 | **移出 D3b**，另立小切片，不在高风险协调器中夹带全事件枚举迁移（Q10） |
| 11 | "一次原子完成全链"措辞 | 改为**多阶段、可崩溃收敛的闭包事务**；跨对象/事件/备份/归档不存在单原子事务（一致性①） |
| 12 | 历史请求固定旧 coverage matrix | target_kinds 冻结，但计划期按**当前安全下限**扫描新残留位置，差异展示并重新确认，不得按旧矩阵漏擦（一致性②） |
| 13 | 全域归档吊销后启动核验无正式状态 | 核验器正式识别 **key_revoked 归档态**（按 purpose），不再按 active 归档报损坏（Q5） |

Q1–Q10 裁决落位：Q1 有条件通过（§3.1/§7 入向引用闭包）；Q2 通过并收紧（§6.4 外发封锁+能力票据）；Q3 通过（§4.3 time_range 永不进入 processing）；Q4 通过（§1.3 requires_migration_and_activation）；Q5 有条件通过（§3.4/§6.5 双 DEK 同事务吊销+revoked 态识别）；Q6 机制通过、失败语义改判（§3.4）；Q7 驳回旧公式、按 P0-3 重写；Q8 有条件通过（§5 本机真实性凭证+生命周期）；Q9 有条件通过（§3.3 命令键闭包）；Q10 拆分（二次确认进 D3b-5，export 正名移出）。

## v0.2 → v0.2.1 差异表（纯文档一致性收口）

| # | v0.2 | v0.2.1 |
|---|---|---|
| 1 | drift 后可"同一请求确认扩大计划、原 cutoff 不变"；global 不区分诞生时间 | **drift 唯一出路=撤回并重新登记（新 cutoff）**，删除同请求扩大路径；**global 同样遵守 cutoff**，全域=类别全覆盖而非绕过切点（P0-1，§4.2/§4.3） |
| 2 | EvidenceBody 对 hard_delete 也密封保留；PlanBody 称"安全删除" | hard_delete 终验+HMAC 完成后**立即吊销 EvidenceBody DEK**，Receipt 初始稳定状态即 evidence_revoked；PlanBody/EvidenceBody 收敛一律 **DEK 吊销 + 尽力物理删除**，不称安全删除（P0-2，§3 表/§5.2/§6.2） |
| 3 | HMAC 覆盖"Receipt 全字段"（自引用 credential.hmac） | 三个**域隔离**规范投影：scope-v1 / evidence-v1 / receipt-v1；receipt HMAC 只签 unsigned_receipt（排除 credential.hmac、运行时验证状态、UI 派生字段）；证据吊销后凭已保存 evidence_commitment 仍可自验（P0-3，§5.3） |
| 4 | 请求 created 事件在切点后"永不被自己擦除"，subject/reason 残留 | 完成阶段增加**治理自清理**：按 request_id 精确定位并 redact 请求 created/updated 事件可擦 body/link 中的 subject/reason；这是治理闭包，不受业务 cutoff 排除；Receipt 治理事件从一开始只写最小字段（P0-4，§3 表/§4.1/§6.5） |
| 5 | erasure_references_unlinked 可为第三种 linkless 审计事件 | **必须携带严格新 Governance/Redaction Link**（仅 erasure_request_ref、计数、算法版本，无目标 ID）；扩 EventRegistry 走显式 D3a 变更，不绕过 isLinklessAuditEnvelope（P0-5，§3.1/§7） |
| 6 | failed 既不可回退又可 resume，语义冲突 | 可恢复执行故障=**processing + execution_state=recovery_required**（可 resume）；failed 仅用于确认无法继续、未签 Receipt 的**终止诊断**（不可 resume；恢复只能在 processing 态发生）；committed 后重验失败=recovery_required，**已有 Receipt 不得静默改 failed**；prepared abort 回 recorded 或 withdrawn（P0-6，§6.1/§6.3） |
| 7 | 能力票据是普通 `{request_id,phase,nonce}` 对象，可被任意模块伪造 | 票据为**进程内不可序列化身份票据**（协调器私有 WeakSet/Map 登记）或进程内随机密钥 MAC；存储端同时核对票据身份/journal request_id/phase/允许端口；重启先验证 journal+PlanBody 再重签；票据不进文件/日志/IPC/preload/renderer（P0-7，§6.4） |

## 0. 一句话定位

D3b 把 D1 以来只登记、不执行的 `ErasureRequest`（`request_status=recorded`、`execution_availability=unavailable_until_d3b`）变成一条**主进程内部、多阶段、可崩溃收敛、闭包可验证、恢复不复活**的擦除闭包事务：在冻结的 cutoff（`ledger_seq < cutoff_event_seq`、`generation < cutoff_generation`）与 scope 内，分阶段完成「计划密封 → 对象当前态移除与入向引用清洗 → 事件三层 redaction（复用 D3a-4 原语）→ 命令幂等墓碑 → 派生索引/缓存/草稿清理 → 加密备份批量吊销 → 激活归档吊销/重密封 → 隔离区清理 → 请求自身治理自清理（subject/reason）→ EvidenceBody 密封与 ErasureReceipt 签发（hard_delete 随即吊销证据 DEK）」，永久最小信封始终不动。

它是**多阶段闭包事务**，不是单原子事务：对象、事件、备份 registry、归档密钥分属不同文件/目录，不可能一次原子落盘；不变量由"阶段幂等即状态 + journal 恢复矩阵 + 全部所选可控组验证通过才算 completed"共同保证。它不是工厂重置（不换账本身份、不动激活元组），不是迁移（不搬存储模式），也不是单次 redaction（D3a-4 只证明三层内部可擦；D3b 承担全域闭包与"不复活"的最终责任）。

## 1. 边界（硬约束）

### 1.1 本片做什么

1. kernel 纯函数：scope/cutoff 成员资格与 drift 检测、入向引用闭包规划、擦除闭包规划（分组目标清单）、覆盖矩阵 v1 与当前安全下限差异、保守备份选择、ErasureReceipt/ErasureEvidenceBody Schema、HMAC 凭证纯函数（可注入签名器）、能力票据类型、journal/plan-body Schema。
2. 文件端对象当前态擦除存储端口（triple_authoritative 限定，work-view 单事务，含入向引用清洗与擦除专用最小审计事件）。
3. 主进程 ErasureCoordinator（CJS，electron/lib/erasure/）：最小 journal + 加密 plan body、journal↔请求状态恢复矩阵、分阶段执行、崩溃续跑、全局擦除锁、外发封锁、阶段能力票据。
4. D3a-4 原语的 D3b 调用面：传入 `erasure_request_ref` 与 `credential_alg_version`（D3a 阶段恒 null 的两个预留字段在 D3b 落值），不修改原语事务语义。
5. 备份崩溃安全批量吊销（含挂凭证单次落盘）、D2 前明文备份批量物理删除、激活归档双 DEK 同事务吊销/范围重密封事务、隔离区清理。
6. ErasureEvidenceBody 密封、ErasureReceipt 签发（仅 completed/failed 两终态）、ErasureRequest 状态机推进与最小治理记录保留、reason/subject 可擦体清理。
7. UI：闭包预览（hard_delete 强制组展示）、矩阵差异重新确认、scope drift 撤回重登引导、二次确认、回执查看、边界声明、未激活引导。
8. 隔离 userData 全链 verify（迁移→激活→丰富造数→三类 scope 擦除→崩溃注入续跑→重启→字节哨兵→导出/导入/备份恢复/归档恢复全部不复活→回执与证据核对）。

### 1.2 本片不做什么

- 不做 Web/BrowserStorage 擦除：Web 最高仍为 inline_with_validated_shadow；Web redaction 与 Web 激活/密钥立法是独立后续工作。
- 不做 legacy inline/shadow 文件库擦除：不激活不擦除（§2.3）。
- 不做 time_range 真实执行（§4.3）。
- 不做真工厂重置（新账本身份、清空激活元组的独立协调器；D3b 后单独立法）。
- 不做 8B ProposalRecord→CandidateEnvelope 合流。
- 不做 exported→export_generated 正名（Q10 拆分，另立小切片；D3b 不做全事件枚举迁移）。
- 不承诺擦除用户手动复制到系统外的导出文件；UI 必须如实声明该边界（M3-PLAN §4）。
- 不新增 renderer/preload **写**通道绕过既有命令面：执行确认走主进程治理命令路径（与 RequestErasure 登记同级 IPC，主进程校验可信发送者），擦除动作本身无 renderer API。
- 不删除/改写任何永久最小信封；不重排事件；不通过事件重放重建对象。
- v1 不签发 `partially_completed`（枚举保留给未来策略）：终态只有 completed / failed（§6.1）。

### 1.3 平台与模式门

| 后端 | D3b 执行能力 |
|---|---|
| JsonFileStorage @ triple_authoritative | **唯一生产执行路径** |
| JsonFileStorage @ inline_only / validated_shadow | 拒绝执行：ERR_ERASURE_REQUIRES_TRIPLE，请求保持 recorded，execution_note=requires_migration_and_activation（Q4） |
| JsonFileStorage @ activating / recovery_required | 拒绝新擦除请求；既有 erasure journal 按恢复矩阵处理 |
| MemoryStorage | 纯函数/事务模型测试替身（沿用 D3a-4 harness 纪律，不加生产构造开关） |
| BrowserStorage | 不实现协调器与 redaction；markCommandErased 既有契约保留 |

## 2. 已就位资产盘点（不重复造轮子）

- **D3a-4 `redactEventTriples`**（文件端，triple 限定）：单事务完成 EventBody/EventLinkBody 墓碑替换 + 每目标一条 `body_redacted` 审计事件；changed 批次 generation+1/seq+N、no-op 零写入；幂等即三层当前态；objects/proposal_ids 闭包规划 `planEventRedaction` 已存在；成功后清空 view-cache；快照闸门在任何随机 ID/墓碑/审计草稿生成前完成全批次校验。D3b 分批调用并传入 `erasure_request_ref`、`credential_alg_version`。
- **D3a-4-3 `markCommandErased(key, command)`**：三后端命令墓碑（无 fingerprint/无 receipt，同键重放 ERR_CONTENT_ERASED），文件端 clone→meta 事务→swap 原子、Browser WAL 闭合、重试身份不漂移、缺键 ERR_NOT_FOUND（清单漂移，不造幽灵墓碑）。
- **D3a-3-4 激活归档**：`legacy-event-archive.enc` / `migration-provenance.enc` 两把独立随机 DEK（AES-256-GCM，AAD=activationId|purpose），wrapped DEK 登记在固定根 `archive-keys.json`（entry status:active）；`openArchiveBundle(protector, {activationId, files})` 可开封；启动期 `verifyArchiveIntegrity` 完整性核对。模块头已预留"吊销=删除/标记 wrapped DEK"，**吊销/重密封事务由 D3b-3 新增**。
- **D2-3 `EncryptedBackupService`**：每备份随机 DEK + AEAD + safeStorage 包装，registry 记录 covered_generation/content_sha256/status；现有 `revokeBackupKey` 与 `attachErasureCredential` 是**两次顺序落盘，D3b 不可直接串联**，D3b-3 新增崩溃安全批量接口（单次 registry 落盘完成"全部吊销+挂同一凭证"，幂等续跑）；`restoreBackup` 已实现 ERR_ERASURE_CREDENTIAL / ERR_BACKUP_KEY_REVOKED 检查。
- **D2 quarantine**：`createProtectedSeal(protector)`（gp-quarantine AAD），含未知字段/坏片段加密原件。
- **D1 ErasureRequest**：`RequestErasureInputSchema`（scope_kind、target_kinds、expanded_target_kinds 矩阵创建时固定、reason 可空且为可擦体、hard_delete、cutoff 双切点）、`buildErasureCutoffs`（排他上界 + 安全整数上限）、状态枚举、`EXECUTION_UNAVAILABLE_NOTE`。D3b 对该 Schema 的演进在 §5.4/§6.2 显式列出，兼容已登记请求。
- **D3a-3-2 写入路由门**：activating/recovery_required 全局只读、triple 下三层原生领域事务、forceReset/abortActivation 分流。D3b 的 erasure journal 复用"journal 存在即冻结"模式，但**独立 ledger 判定、独立能力票据，不改 ledger_mode（始终 triple_authoritative），不放宽通用 FileTransaction 白名单**。
- **D3a-3-4 ActivationFileTransaction / bootstrap 决策树**：严格事务、pre-commit guard、committed journal 重启验证后幂等删除才开放业务写。ErasureCoordinator 的归档/计划事务照此纪律，使用独立严格事务。
- **redacted 三态不复活**：redacted→present 导入永久 ERR_CONTENT_ERASED；portable/full_audit 只导出墓碑；Session/ObjectHistory DTO 已无 payload/hash/body_id。

## 3. 擦除闭包矩阵（matrix v1 冻结映射）

以 D1 `ERASURE_TARGET_GROUPS` 为权威分组；规划器逐 kind 产出"在范围内的具体目标 + 动作 + 验证方式"。**目标清单（ID 级）只存在于加密 ErasurePlanBody 与密封 EvidenceBody，journal 信封与 Receipt 不存目标 ID。**

**hard_delete 语义（P0-1 冻结）**：`hard_delete=true` 时有效目标集 = 全部系统可控副本组（下表全部行，含备份、归档、quarantine、命令台账、缓存、证据计划体）；任一组在当前平台不可用或无法确定目标集 → ERR_ERASURE_GROUP_UNAVAILABLE，**拒绝执行**，不进入 processing。普通类别子集（hard_delete=false）只执行所选组，UI/Receipt 措辞只能用"已擦除/已 redact"，**禁止出现"不可恢复/彻底删除"**。

| 组 | kind | D3b 动作 | 验证 |
|---|---|---|---|
| authoritative_business_content | growth_object | 在范围对象**物理删除**（不立对象墓碑）；同时执行**入向引用清洗**（§3.1） | 字节哨兵 + 重启 getObject 不存在 + Context Compiler 不可见 + 无残留入向引用 |
| authoritative_business_content | content_body | 事件 EventBody present→redacted（D3a-4 原语） | bodies 文件无 payload/hash 哨兵 |
| workspace_content | conversation_thread/message/turn/context_input | 工作空间对象物理删除（线程按 §5 闭包级联）+ 入向引用清洗 + 对应 triple redaction | 线程读取不存在 + 无孤儿消息 + 事件仅信封 |
| drafts_and_temp | draft | 删除在范围草稿，不留删除标记 | 存储文件无哨兵 |
| event_content | event_content_bodies / event_derived_payloads | `planEventRedaction({kind:'objects'})` 闭包：created snapshot、updated delta、proposed proposal、document/artifact 等 present body 全入目标；link 同步墓碑 | disposition 账实相符；审计事件数=changed 数 |
| derived_index_and_cache | derived_index / export_cache | view-cache 同事务清空；派生索引重建后不含在范围数据；导出工作目录/临时包清理；**journal 期间禁止新建备份/导出**（§6.4） | 重建缓存无哨兵；临时目录无残留 |
| backup_and_recovery | backup | ①journal 建立后封锁新备份；②**v1 最保守：计划快照中全部 active 加密备份经崩溃安全批量接口吊销 + 挂擦除凭证**（§3.2）；③D2 前明文 gp:backup-* 与临时/恢复文件**批量物理删除并造册**；④恢复演练：吊销备份恢复必败 | restore 抛 ERR_BACKUP_KEY_REVOKED/ERR_ERASURE_CREDENTIAL；明文包 grep 无哨兵；批量操作中断后锁不解除 |
| external_residue | external_residue | 当前无外发持久化（D0 资产表口径）："本就为空 + 无残留断言"；系统外手动副本=**能力边界声明**，UI 明示，不计入 completed/failed 判定 | 资产表逐项核对 |
| idempotency_and_execution_ledger | idempotency_ledger | 全局：除治理最小台账外全部 `markCommandErased`；范围：按 §3.3 键闭包；无法归属键按 Q9 处理 | 同键重放 ERR_CONTENT_ERASED；墓碑无正文哈希；GC 不扫墓碑 |
| governance_erasable_content | governance_record | 完成阶段执行**治理自清理**（按 request_id 精确定位，不受业务 cutoff 排除，见 §4.1）：redact 本次 ErasureRequest 自身 created/updated 事件可擦 EventBody/Link 中的 subject_ref/reason，以及请求治理对象的可擦体，保留"曾发起/已完成/Receipt 引用"最小骨架；其他治理记录在范围可擦体按治理投影 redact；Receipt 治理事件从一开始只写最小字段 | 导出 governance_records 无 reason/无在范围 subject 哨兵；请求自身事件信封保留、可擦层无 subject/reason |
| activation archives | legacy-event-archive.enc / migration-provenance.enc / archive-keys.json | hard_delete/global：双 purpose DEK **同事务吊销**（§3.4）；范围：开封→过滤→**新 DEK 重密封事务**，旧 DEK 同事务吊销；重密封/吊销未收敛前请求 failed 且锁不解除（§3.4） | 吊销后 openArchiveBundle 必败且启动核验识别 revoked；重密封后完整性通过、旧内容无哨兵、旧 DEK 不可解；"迁移恢复导出"对 revoked purpose 关闭 |
| quarantine | 加密隔离区原件 | 删除在范围对象的隔离条目（按 source 关联）；整包密封则重密封；无法确定关联 → 按 hard_delete 强制组处理（整包密钥吊销/删除） | 隔离区开封后无在范围片段 |
| proposal | ProposalRecord（Workspace/Candidate 域） | 在范围候选物理删除；proposed EventBody 由事件闭包 redaction；入向引用清洗同规则 | proposals.json 无记录；事件仅信封 |
| reminder / session 临时态 | reminder-state、会话投影 | 可重建展示态清空重建；与在范围对象关联的主动关闭决定一并清洗，无关的主动关闭决定保留 | 重启后投影无哨兵 |
| ImportAlignmentStub | event-alignment-stubs.json | stub 仅含 seq/对齐元数据（无正文无关系）：v1 保留 + 无残留断言；若后续版本字段含在范围标识，升 matrix 版本处理 | stub Schema 字段逐项核 |
| erasure plan/evidence（新增） | ErasurePlanBody / ErasureEvidenceBody | plan body 在完成收敛或 prepared abort 后**吊销其 DEK + 尽力物理删除**（不称"安全删除"，密文残留也不可解）；evidence body：普通子集 erasure 密封保留，**hard_delete=true 时终验与 Receipt HMAC 完成后立即吊销 EvidenceBody DEK**，Receipt 初始稳定状态即 evidence_revoked（§5.2） | abort/收敛后计划体不可解；hard_delete 后证据体不可解、Receipt 凭 evidence_commitment 仍可自验；子集 erasure 证据体密封可验 |

**闭包完整性原则**：规划器只读 present link/body 与对象关联做决策，不读 payload 内容做对外输出；规划结果是全有或全无的分组清单——任一组无法确定目标集（corrupt/unknown/索引断裂/scope drift/未归属命令键且未获保守授权）→ 规划失败，**不进入 processing**。

**矩阵演进（一致性②）**：请求创建时冻结 target_kinds 与 matrix_version；计划提交时规划器按**当前代码的安全下限**重新扫描所选 kind 的全部残留位置（含新版本新增位置）；具体目标集相对登记时预览出现差异 → 展示差异并要求用户**重新确认**后才允许密封计划；不得按旧矩阵漏擦，也不得静默扩大。

### 3.1 入向引用闭包（P0-5/Q1）

规划器除"被删对象集合"外，必须产出第二份集合：

1. **引用解除集合**：扫描存活对象中指向被删对象的关系字段（commitment_ref_id、why_ref_ids、来源引用、context 派生关系等，字段清单来自 Registry/对象 Schema 白名单，不做自由字符串猜测）。动作：在对象擦除事务中把引用置空/移除数组成员，必要时对存活对象做最小结构修补。
2. **阻断集合**：出现在未知 Schema 字段、无法在不破坏对象不变量的前提下安全解除、或引用方自身处于 quarantine/损坏态 → **blocking，整次规划失败**。
3. **审计纪律**：引用清洗**不得**产生包含目标 ID 的普通 updated 事件；统一产生擦除专用最小审计事件（暂名 `erasure_references_unlinked`，family=audit、system/system）。**该事件不是 linkless 事件**（D3a 已冻结合法 linkless 仅 system/system 的 exported/imported）：它必须携带一个严格的新 Governance/Redaction Link，字段仅含 `erasure_request_ref`、解除计数、credential 算法版本，**不含任何被删目标 ID**；新增事件类型走显式 EventRegistry 变更（D3a 变更流程），不得绕过 `isLinklessAuditEnvelope`。目标 ID 只进加密 plan body/evidence。
4. 引用清洗与被引用对象删除在**同一个对象擦除事务**内完成，避免"对象已删、引用悬挂"的中间态对外可见。

### 3.2 备份保守选择与批量吊销（P0-3/Q7）

- `covered_generation` 只是备份快照的头世代，**不是成员证明**：generation=50 的整库备份可以含 generation=10 的目标。v1 不做"按 cutoff 推断不含目标"。
- **v1 冻结策略（最保守）**：计划快照中 `status=active` 的加密备份**全部吊销**（无论 single/thread/global scope——整库快照无法证明不含目标）；未来若引入对象成员清单再收窄。
- journal prepared 后**备份创建一律封锁**（§6.4），保证"计划快照=最终备份集合"，不存在擦除期间产生的新副本。
- 新增 `batchRevokeForErasure(backupIds, credentialId)`：在内存中对全部目标 record 置 wrapped_dek=null/status=key_revoked/revoked_at 并挂同一 erasure credential，**registry 单次原子落盘**；崩溃在落盘前=全无（续跑重做），落盘后=全有（续跑核对幂等）；禁止循环调用现有两次保存接口。
- D2 前明文备份/临时/恢复文件：批量删除 + 造册更新同为单次崩溃安全批次；任一删除失败 → 阶段未完成、锁不解除。
- 吊销后恢复路径必须分别命中 ERR_BACKUP_KEY_REVOKED / ERR_ERASURE_CREDENTIAL（D2 已实现，补全链演练）。

### 3.3 命令键闭包（Q9）

- 全局擦除：除治理最小台账（erasure_request_id、随机/HMAC 删除凭证、首次处理结果、防重复 tombstone、policy_version）外，命令台账全部 `markCommandErased`。
- 范围擦除：经对象历史/可擦关联体/Provenance 推导"创建/修改过在范围对象"的命令键闭包；**无法证明归属的键**二选一，规划期决定：
  - 默认：**blocking**（ERR_ERASURE_UNMAPPABLE_KEYS，规划失败，不进入 processing）；
  - 用户在确认页明确勾选保守策略后：对**全部非治理命令键**下墓碑（会损失无关命令的幂等回执，不影响对象数据），该选择记入 plan body 与 Receipt 计数。
- 调用必须按台账既有 command 同名；缺键 ERR_NOT_FOUND 属清单漂移，计入阻断而非造幽灵墓碑。

### 3.4 归档吊销/重密封事务（Q5/Q6/P0-2）

- **全域（hard_delete/global）**：独立严格事务把 archive-keys.json 中两个 entry **同时**置 status=key_revoked、wrapped_dek=null、挂 erasure credential、revoked_at；两份 .enc 密文保留。落盘要么两个 entry 都吊销、要么都不吊销。
- **范围擦除**：主进程持 protector 开封 → 按 plan body 的目标闭包过滤明文 → 用**新随机 DEK** 重密封受影响 purpose（新 IV/新 key_id）→ 新密文与新 keys 经独立严格事务一次性 stage+pre-commit guard+commit，旧 DEK 同事务吊销；崩溃恢复只收敛 stage 既有字节，**绝不重新生成 DEK/IV**（沿用 D3a-3-4 纪律）。
- **启动核验器正式识别 revoked 态**：archive-keys 中 purpose entry status=key_revoked 是擦除后的合法终态，verifyArchiveIntegrity 按 activation 状态 + purpose 状态分别判定（active 必须可验、revoked 不得再被当损坏，也不得被任何恢复/导出路径开封）。
- **失败语义改判**：只要内部归档仍可能含目标正文（重密封失败、双吊销未收敛、stage 残留无法判定），请求**保持 processing + execution_state=recovery_required 与全局维护锁**，只能 resume/repair；确认无法收敛才转 failed 终止；**不签 partially_completed、不解锁、不开放外发**。
- 已吊销 purpose 的"迁移恢复导出"永久关闭；重密封后的归档恢复导出只得到过滤后内容。

## 4. cutoff、scope 与权威成员证据（P0-4）

### 4.1 切点（复用 D1，冻结不改算）

- 事件在范围 ⇔ `ledger_seq < cutoff_event_seq`；世代在范围 ⇔ `generation < cutoff_generation`；切点由**登记时** `buildErasureCutoffs(getLedgerHead())` 冻结并写入请求。
- 请求自身 created 事件与执行期 body_redacted/Receipt/引用清洗审计事件都在切点之后，其**永久信封永不被自己擦除**。
- **治理自清理例外（P0-4）**：请求自身 created/updated 事件的可擦 EventBody/Link 若含 subject_ref/reason，在完成阶段由协调器按 `erasure_request_id` 精确定位并 redact；这是治理闭包动作，不受业务 cutoff 排除（切点只约束业务数据范围，不保护请求自身泄漏的 subject/reason）。Receipt 治理事件从落盘起就只写最小字段，不包含 subject/reason。

### 4.2 当前态对象的成员资格（消除问号）

对象当前态文件不携带权威世代，**objectSeq 不是世代证据**。成员资格统一以三层历史为权威证据：

- **在范围判据**：对象存在一条 `created` 生命周期事件且其 `ledger_seq < cutoff_event_seq`（对象诞生于切点前）；single/thread scope 还须满足 subject_ref/线程归属匹配。
- **排除**：created 事件 seq ≥ cutoff 的对象（切点后新建）一律排除，**global 也不例外**——global 表示目标类别全覆盖，不表示绕过 cutoff；缺失 created 事件且无法经 stub/Provenance 证明诞生时间的对象 → 规划 blocking（无法证明在切点前存在）。
- **登记后、计划提交前的结构变化 = scope drift**：规划器在密封计划前重算 scope 闭包并与登记时快照比对。出现下列任一情况返回 **ERR_ERASURE_SCOPE_DRIFT**，拒绝本次执行：
  - scope 内线程在切点后新增消息/轮次（避免留下孤儿消息或误删切点后消息）；
  - 在范围对象在切点后被更新（擦除会连带抹掉切点后内容）；
  - 成员集合因新写入/导入相对登记快照发生增减。
- **drift 唯一出路（P0-1 冻结）**：撤回请求并**重新登记**，由新登记生成新 cutoff；不存在"同一请求确认扩大计划、原 cutoff 不变"路径。Receipt 只对"某 cutoff 之前的闭包"负责，切点后数据必须由新 cutoff 的新请求处理。未重新登记前不得进入 processing。

### 4.3 scope 解释

- `single_object`（`<type>:<uuid>`）：该对象 + 其历史 triple 闭包 + 关联候选/草稿/派生 + 入向引用清洗；先过 §4.2 证据与 drift 闸。
- `conversation_thread`：线程 + 切点前消息/轮次/context_input 的当前态与事件闭包；切点后新消息触发 drift，只能重新登记。
- `global`：矩阵 v1 全部类别（hard_delete 时无差别），但成员仍以 cutoff 为界——切点后新建/更新的数据不在本请求内，需要时重新登记；归档走双 DEK 吊销。
- `time_range`（Q3）：v1 **只登记、不执行**：保持 recorded，execution_note 明确 policy v2 前不可执行；**不得进入 processing、不得生成空 Receipt、不得占 journal**。

## 5. ErasureReceipt 与 ErasureEvidenceBody（P0-6/Q8）

### 5.1 永久 ErasureReceipt（治理域记录，不含任何人生对象标识）

```
{
  id, type:'erasure_receipt', status:'active', created_at,
  erasure_request_id,              // 随机定位符；请求自身的 subject/reason 可擦体完成后被清
  policy_version:'gp-erasure-v1', matrix_version:'gp-erasure-matrix-v1',
  scope_kind,                     // 枚举；single/thread 也不放原始 subject_ref
  scope_commitment,               // HMAC(key,"scope-v1"‖canonical(scope 描述符))，含 subject_ref 但不可逆推
  cutoff_event_seq, cutoff_generation,
  head_at_execution: { generation, next_event_seq },
  hard_delete: boolean,
  groups: [ { group, kind, result: 稳定枚举, counts?: {…}, retained_reason?: 稳定枚举码 } ],
  evidence_ref,                   // 密封证据体定位符（key_id/文件名），不含内容
  evidence_commitment,            // 证据体规范字节的 HMAC 承诺
  credential: { alg:'gp-erasure-hmac-v1', key_id, hmac, issued_at },
  completion: 'completed',        // v1 只签发 completed；失败无 Receipt（请求 failed + 诊断）
  completed_at,
  legacy_archive_status: { inline: 'revoked'|'reseeded'|'untouched', provenance: … },
  backup_status: { active_remaining: 0, revoked_count, plaintext_deleted_count },
}
```

- `result` 枚举：cleaned / already_empty / retained_minimal / revoked / reseeded / out_of_scope_by_kinds；retained_reason 为封闭枚举码，不是自由文本。
- Receipt 落盘同时产生一条治理事件（最小信封 + 可擦治理 link，明细不进信封）。
- **永久 Receipt 不存 subject_ref、不存 event_id/tombstone 枚举、不存备份/归档 ID**；这些只进证据体。

### 5.2 可擦 ErasureEvidenceBody（safeStorage 密封）

- 独立密封文件（与归档同构：随机 DEK + AES-256-GCM + KeyProtector 包装，独立证据密钥登记），内容：有序 event_id/tombstone_token 枚举、目标 object_id 映射、入向引用清洗明细、被吊销备份/归档 ID 与凭证对应、scope 原文描述符、规划计数明细。
- Receipt 的 `evidence_commitment` = HMAC(key, "evidence-v1" ‖ canonical(evidence 明文))（§5.3）；密封后证据体可被独立核验而不暴露内容（验密 + 重算承诺）。
- 证据体是**可擦治理内容**：后续擦除请求（尤其 global）覆盖它——吊销证据 DEK 后，永久 Receipt 仍在，但"某次擦除具体关联了哪些人生对象"不可再恢复。
- **hard_delete 强制吊销（P0-2）**：hard_delete=true 时，全部所选可控组终验通过、Receipt HMAC 签署完成后，**立即吊销 EvidenceBody DEK**（与 Receipt 落盘同处最终闭包，先签 Receipt 再吊销，保证 commitment 已持久化）；该 Receipt 的初始稳定验证状态即 `evidence_revoked`，永久 Receipt 只保留 evidence_ref、evidence_commitment、计数与结果。普通子集 erasure（hard_delete=false）证据体密封保留。
- 证据体密封在 Receipt 提交**之前**完成并纳入同一阶段闭包；证据体密封失败 = 请求进入 failed 终态（§6.1）。

### 5.3 HMAC：本机真实性凭证（Q8，明确不是不可否认证明）

- **定位**：gp-erasure-hmac-v1 只证明"在本机、由持有 safeStorage 密钥的主进程签发且未被篡改"，**不构成第三方不可否认证据**；文档/UI 不得使用"防篡改证明/法律凭证"措辞。SHA-256 系列（WAL/备份/密文校验）继续只称完整性/损坏检测。
- **密钥生命周期**：首次签发时生成随机 32B HMAC key，经 safeStorage 包装存于设备配置目录（与备份 KEK、归档 DEK 相互独立），登记 alg/key_id/created_at；v1 **不轮换、不导出**；密钥随 safeStorage 生命周期存在（换机/OS 密钥库重置即丢失）。
- **三个域隔离的规范投影（P0-3，禁止自引用）**，canonical 编码规则（键排序、UTF-8、无多余空白）在 D3b-0 冻结并加已知向量测试：
  - `scope_commitment   = HMAC(key, "scope-v1"   ‖ canonical(scope 描述符))`（含 subject_ref，不可逆推）；
  - `evidence_commitment = HMAC(key, "evidence-v1" ‖ canonical(evidence 明文))`；
  - `receipt_hmac        = HMAC(key, "receipt-v1"  ‖ canonical(unsigned_receipt))`。
  - `unsigned_receipt` = Receipt 全字段投影，但**显式排除**：`credential.hmac` 自身、运行时验证状态（verified/evidence_revoked/key_unavailable 是读取期派生值，不落盘）、任何 UI 派生字段。
- **持久来源**：Receipt 自验只依赖**永久 Receipt 自身**（含已保存的 scope_commitment/evidence_commitment 与 receipt_hmac）；EvidenceBody 不是 Receipt 验签的必需来源——证据体被吊销后，Receipt 仍可凭已保存的 evidence_commitment 验证自身签名；只有"重算证据承诺、核对明细"才需要证据体在场。journal/plan body 收敛删除后不影响验签。
- **丢钥/证据缺失的稳定状态**（读取期显式区分，不报错、不猜）：
  - `verified`：密钥可用、receipt_hmac 匹配、证据体在场且 evidence_commitment 重算匹配；
  - `evidence_revoked`（hard_delete 初始态即此）/`evidence_absent`：receipt_hmac 仍可验、承诺值在，但证据体不可解/不在场，关联明细不可得——合法终态；
  - `key_unavailable`：safeStorage 密钥丢失（换机/密钥库重置），Receipt 结构有效但无法验签——稳定展示状态，**不是存储损坏**，不触发 recovery。
- D3a-4 预留字段在执行时落值：RedactionEventLink.`erasure_request_ref`=请求 id、`credential_alg_version`='gp-erasure-hmac-v1'。body_id/tombstone_token 始终只是随机定位符，不承担授权/删除证明。

### 5.4 请求 Schema 演进（兼容已登记请求）

- ErasureRequest 增补：execution_availability 按 scope/模式细化（requires_migration_and_activation / time_range_policy_v2_unavailable / ready）、processing 阶段字段、receipt_ref/evidence_ref 落位、scope 登记快照（结构摘要，不含正文）。
- 历史 recorded 请求缺新字段按 v1 缺省处理；执行前一律经过当前矩阵安全下限与 drift 重新确认（一致性②）。

## 6. 协调器、journal 与能力票据（D3b-2）

### 6.1 请求级状态机

```
recorded ──用户确认+计划密封提交──▶ processing ──全部组终验+Receipt 签发──▶ completed
                                    │  ▲
                            可恢复故障│  │resume/repair（同 plan、阶段位图幂等续跑）
                                    ▼  │
                          processing + execution_state=recovery_required（维护锁保持）
                                    │
                       确认无法继续（终止诊断，未签 Receipt）
                                    ▼
                                  failed（终止，不可 resume；只能保留诊断或另立新请求）
recorded ──用户撤回，或 prepared 阶段 abort（按用户选择）──▶ withdrawn / 回到 recorded
```

- **可恢复执行故障不进 failed**：阶段失败、IO 故障、重密封/吊销未收敛、committed 后重启重验失败，请求**保持 processing**，另记 `execution_state=recovery_required`，维护锁不解除，只能 resume/repair。
- **failed 仅用于终止诊断**：确认无法继续且尚未签发 Receipt（如计划体/证据永久损坏、闭包存在不可解除阻断且用户放弃）；failed 不可原地回退、不可 resume；漏擦补偿 = 新 ErasureRequest（新切点）。
- **committed 后重验失败**：属于 processing+recovery_required，由协调器续跑收敛；**已有 Receipt 不得静默改成 failed**——Receipt 是治理记录，若终验发现 Receipt 与实际闭包不符，只能补发治理更正事件并保持维护锁，等待收敛或人工诊断。
- prepared 阶段 abort：journal 与 plan body 清理后，按用户选择回到 recorded（可重新确认执行）或 withdrawn；**committing 后禁止 abort**，只能 resume/repair。
- 每次状态推进带 expected_version 乐观锁；错误只存稳定 code + 阶段 + 脱敏摘要，路径/正文/校验原值进本地受保护诊断区（D2 纪律）。

### 6.2 journal 最小信封 + 加密 ErasurePlanBody（P0-7）

- **erasure-journal.json（最小严格信封）**：`{version, data:{phase, erasure_request_id, plan_body_ref, plan_commitment, created_at, updated_at}}`，外层/内层双 `.strict()`，文件/Web 共用解析器（Web 不执行但不错造）；信封内**没有任何目标 ID/备份 ID/归档映射**。
- **ErasurePlanBody（safeStorage 加密）**：各组目标定位符、备份/归档候选 ID 映射、cutoff、登记/计划双结构摘要、各组预期计数、期望 head、HMAC/凭证草稿位、阶段完成位图。密封为独立文件（plan_body_ref + commitment 入信封）；abort 或完成收敛时**先吊销 PlanBody DEK，再尽力物理删除密文文件**——不使用"安全删除文件"措辞，残留密文在密钥吊销后不可解，删除失败只记诊断、不阻塞解锁（密钥已吊销即闭包成立）。
- phase：prepared → committing → committed。prepared = 计划已密封、等待进入业务阶段；committing = 任一业务阶段已开始（此后禁 abort）；committed = 全部阶段完成、待重启/重验收敛。

### 6.3 journal ↔ 请求状态统一提交协议与恢复矩阵

跨"治理对象（请求状态）/journal 文件/计划体文件"不存在单原子事务，冻结**有序提交 + 启动恢复矩阵**：

提交顺序：①密封 ErasurePlanBody（独立文件，先 fsync）→ ②写 journal prepared（fsync + 父目录）→ ③领域事务把请求 recorded→processing。

| 启动时观测 | 判定 | 恢复动作 |
|---|---|---|
| 无 journal、请求 recorded/withdrawn | 空闲 | 正常 |
| plan body 在、无 journal、请求 recorded | ①后崩溃的残留 | 删除孤儿 plan body（其内容从未生效），请求保持 recorded |
| journal prepared、请求 recorded | ③前崩溃 | 视为未开始：经用户确认可 abort（删 journal+plan body），或重新确认后续跑 |
| journal prepared、请求 processing | 正常 prepared | 允许 abort（清理后回 recorded 或 withdrawn，按用户选择）或 resume（从阶段位图起点，幂等即状态） |
| journal committing/committed、请求 processing | 执行中崩溃 | **只能 resume/repair**（execution_state=recovery_required），逐阶段按位图收敛；全部组验证通过才允许签 Receipt 进 completed |
| 无 journal、请求 processing | 证据缺失 | **fail-closed：recovery_required**（不得凭请求状态重造计划；无法恢复时由用户/诊断转入 failed 终止） |
| journal committed、请求 completed（Receipt 已签发） | 收敛前重启 | 重跑闭包核对：重验通过→幂等删 journal/plan body、解锁；重验不过→**completed + execution_state=recovery_required，维护锁保持并 resume 收敛，Receipt 不得改成 failed** |
| journal 任意阶段、请求 failed | 终止诊断 | failed 不可 resume；经用户确认吊销并清理 journal/plan body（DEK 吊销+尽力物理删除），保留脱敏诊断；补偿另立新请求 |
| journal 信封/plan commitment 校验失败、ID 不匹配 | 损坏 | recovery_required，不删现场、不猜测 |

- completed 收敛：重启验证（应擦尽擦、凭证可验、四路径不复活）通过后，幂等吊销/删除 journal 与 plan body，才开放业务写/外发；验证不过保持 recovery_required + 锁（P0-6）。
- 同一时刻只允许一个 erasure journal；新请求执行必须等前一请求收敛。

### 6.4 维护锁：业务写与数据外发全封锁（Q2）

journal 存在期间（prepared 起至收敛删除止），除协调器持票写入外**全部**拒绝：

- 业务领域写（对象/候选/事件/治理常规写，复用 D3a-3-2 冻结路由）；
- **数据外发**：portable/full_audit 导出、"迁移恢复导出"、备份创建、Context Compiler/AI 上下文发送与任何模型发送路径；
- 普通清空/重置/激活/回滚等状态变更入口。
- 统一错误码 ERR_ERASURE_IN_PROGRESS（携带 request_id，不携带计划内容）；只读 UI 可展示进度。

**内部能力票据（P0-7，不可伪造）**：普通 `{request_id, phase, nonce}` 字面量不构成能力（同进程其他模块可自行构造）。冻结实现为二者之一（D3b-2 编码时定，倾向第一种）：

1. **进程内身份票据**：协调器在阶段开始时创建不可序列化的票据对象（闭包/类实例，无 toJSON），登记在协调器私有的 `WeakSet`/`Map`（绑定 request_id、phase、允许端口、签发时刻）；存储端口接收的必须是该对象身份本身（引用相等 + 登记查询），任何外部构造的同形对象都不通过。
2. **进程内随机密钥 MAC**：协调器启动时生成不落盘的随机签发密钥，票据=对 `{request_id, phase, port, nonce}` 的进程内 MAC；存储端持同一密钥校验。

统一规则：存储端**同时**核对票据身份有效、journal 的 request_id 与票据一致、当前 phase 与票据一致、所调端口在该 phase 的允许清单内（events_redacted 票据不能写对象、backups_revoked 票据不能改事件桶）；票据**不进入文件、日志、IPC、preload、renderer**，不可序列化跨进程；重启后旧票据全部失效，必须先验证 journal+PlanBody 进入恢复矩阵，再由协调器重新签发对应 phase 的票据。

### 6.5 阶段顺序（不可逆性递增，密钥操作最后）

1. `plan_committed`：plan body 密封 + journal prepared + 请求 processing（§6.3 协议）；当前矩阵安全下限差异与 drift 闸在此之前完成。
2. `business_erased`：对象/工作空间/草稿/候选删除 + 入向引用清洗 + view-cache（对象擦除端口事务，§7）。
3. `events_redacted`：分批 `redactEventTriples`（传 request_ref/alg），changed/no-op 账实核对。
4. `commands_tombstoned`：§3.3 键闭包逐键墓碑。
5. `caches_and_derivatives_cleared`：派生索引/导出缓存/临时文件/会话投影。
6. `backups_settled`：批量吊销 + 明文备份批量删除（崩溃安全批次，§3.2）。
7. `archives_settled`：归档双吊销/重密封严格事务（§3.4）。
8. `quarantine_cleaned`。
9. `governance_self_cleaned`（P0-4）：按 request_id 精确定位本次 ErasureRequest 的 created/updated 事件，redact 其可擦 EventBody/Link 中的 subject_ref/reason（治理闭包，不受业务 cutoff 排除）；后续 Receipt 治理事件只写最小字段。
10. `evidence_and_receipt_committed`：证据体密封 → 全部所选可控组终验 → 三域隔离 HMAC 计算 → Receipt + 最小治理事件落盘；**hard_delete 时随后立即吊销 EvidenceBody DEK**（Receipt 初始态 evidence_revoked）；请求 completed。
11. journal committed → 重启重验 → 重验通过后吊销 PlanBody DEK、幂等清理 journal/plan body → 解除维护锁；重验不过维持 completed/recovery_required 并续跑（§6.3）。

每阶段记录 head 前后值与完成位图；阶段动作全部幂等即状态（删除幂等、redaction 幂等、墓碑幂等、吊销幂等、重密封收敛 stage 既有密文不重随机 DEK/IV）。

### 6.6 世代/序号

业务擦除、事件 redaction、引用清洗审计、治理自清理、Receipt 各自经既有三层领域事务推进 generation/seq（redaction 已冻结 +1/+N；对象擦除走 commitDomainNative 同规则）。cutoff 在登记时冻结，执行期 head 增长不扩大范围：**scope 闭包内的切点后写入一律 ERR_ERASURE_SCOPE_DRIFT，只能撤回重新登记（§4.2）；与 scope 无关的切点后新数据天然在范围外，不影响本请求**。

## 7. 对象当前态擦除端口（D3b-1，文件端）

- 内部端口（暂名 `eraseDomainObjects`）：输入 {被删对象 id 集 + 入向引用清洗指令集 + 候选 id 集 + 草稿键 + reminder 可重建项 + expected head + 阶段能力票据}。
- clone WorkView → 全量预检（定位符、scope 成员证据、引用解除白名单、head 乐观锁）→ 删除 objects/objectSeq、proposalRecords、草稿、关联 reminder 可重建项，对存活对象执行引用清洗，追加 `erasure_references_unlinked` 最小审计事件（**携带严格 Governance/Redaction Link：仅 erasure_request_ref/计数/算法版本，不含目标 ID；非 linkless，走显式 EventRegistry 变更**），清空 view-cache → 单次 FileTransaction（必要桶集合）→ swapLiveView。
- 第二目标非法、引用阻断、IO 失败：同实例与重启双回滚（D3a-4-1/4-3 work-view 范式），generation 不推进。
- **不删事件信封、不写对象墓碑**；"曾存在"由 redacted 后信封骨架 + 计数型审计事件承担。
- 仅 triple_authoritative + 持票调用；Memory 测试替身同模型；Browser 缺省。
- 与 redaction 分属不同阶段事务（先对象后事件），中间崩溃由 journal 位图续跑收敛；不扩大通用 FileTransaction 白名单。

## 8. UI 与 IPC（D3b-5；export 正名不在本片）

- 入口沿用治理/设置区：我的数据 → 擦除请求（登记 D1 已有）→ 请求详情显示执行可用性（未激活："完成本地数据迁移与激活后可执行"；time_range："该范围类型将在后续版本支持"）。
- 执行确认页：①闭包预览（hard_delete 展示**全部强制组**含备份/归档/quarantine/台账，缺组即不可执行并说明；子集擦除展示所选组且无"不可恢复"措辞）；②备份保守策略明示（将吊销全部 active 备份）；③Q9 未归属键的保守墓碑选项（仅范围擦除出现）；④矩阵安全下限差异的重新确认（scope drift 无同请求确认路径，UI 只提供"撤回并重新登记"）；⑤系统外副本边界声明。
- global + hard_delete 需**二次明确确认**；single/thread 一次确认；processing 中展示阶段进度（阶段名/计数，无正文）。
- completed 后展示 Receipt：逐组结果枚举、备份/归档状态、凭证 alg/key_id 与验证状态（verified/evidence_revoked/evidence_absent/key_unavailable）；processing+recovery_required 展示阶段进度、脱敏诊断与"继续修复（resume）"入口；prepared 阶段提供 abort（回 recorded/withdrawn 二选一）；failed 终止态只展示脱敏诊断与"重新登记请求"指引，**不提供 resume、不提供绕过维护锁的"继续使用"**。
- IPC：新增仅主进程 `gp:data:execute-erasure`（invoke，可信发送者，入参 erasure_request_id + 确认票据/保守选项）与只读 `gp:data:erasure-status`；preload 不暴露任何 redaction/删除/DEK/票据原语；静态扫描门纳入 verify。
- **exported→export_generated 正名移出本片**（Q10），D3b 后另立小切片。

## 9. 切片计划（一片一验收，复签后开工）

| 片 | 内容 | 出口/边界 |
|---|---|---|
| D3b-0 | 纯函数先行：scope/cutoff 成员证据与 drift 检测（drift 唯一出路=撤回重登，global 同守 cutoff）；入向引用闭包（解除/阻断集合、严格 Governance Link 事件 Schema）；矩阵 v1 + 当前安全下限差异；保守备份选择；Receipt/EvidenceBody Schema 与**三域隔离 HMAC（scope-v1/evidence-v1/receipt-v1、unsigned_receipt 投影、已知向量）**、密钥生命周期、丢钥/证据吊销状态；**不可伪造能力票据类型**（身份票据或进程内 MAC）与 journal/plan-body Schema；Q9 闭包推导与 blocking/保守两策略；请求自身事件治理自清理定位规则 | 纯函数、零 IO、不碰存储 |
| D3b-1 | 文件端 eraseDomainObjects（含引用清洗与计数型最小审计事件、work-view 单事务、双回滚、仅 triple+持票）；Memory 测试替身；重启闭合与字节哨兵 | 不接 journal、不碰 DEK |
| D3b-2 | ErasureCoordinator：plan body 密封、最小 journal、§6.3 状态恢复矩阵、阶段状态机（processing+execution_state=recovery_required / failed 终止语义 / prepared abort 回 recorded 或 withdrawn）、**外发封锁与不可伪造阶段身份票据**（重启先验证再重签）、接线 redactEventTriples（request_ref/alg）与 markCommandErased（Q9 策略）；请求状态机 | 不含备份/归档 DEK 阶段（未到阶段不得签 completed） |
| D3b-3 | **独立崩溃安全事务**：备份批量吊销+挂凭证单次落盘、明文备份批量删除；归档全域双 DEK 同事务吊销与范围重密封事务（stage 既有密文收敛）；启动核验器 revoked 态正式识别；quarantine 清理；四路径恢复不复活演练 | 不复用现有非原子两次保存接口 |
| D3b-4 | EvidenceBody 密封；请求自身事件治理自清理（subject/reason）；**全部所选可控组终验通过**才签发 completed Receipt（三域隔离 HMAC、最小治理事件、请求可擦体清理）；**hard_delete 终验签票后立即吊销 EvidenceBody DEK**（初始态 evidence_revoked）；failed 终止态与 recovery_required 锁保持；journal committed 重启重验与收敛（PlanBody DEK 吊销+尽力物理删除） | v1 无 partially_completed |
| D3b-5 | UI（强制组/保守备份/未归属键/矩阵差异/drift/二次确认/Receipt 与验证状态/边界声明/未激活引导）；IPC 面与可信发送者；preload/main/renderer 静态守卫 | 不含 export 正名 |
| D3b-6 | verify-m3-d3b.cjs 隔离 userData 全链（D2 迁移→3-3/3-4 激活→造数覆盖矩阵全部位→single/thread/global→每阶段崩溃注入续跑→重启→字节/投影/导出/备份/归档/证据不复活→Receipt/证据/丢钥状态核对）；全量回归；**hardDelete 解封复签（仅 triple 文件端）** | 整片封板，M3 主线闭环 |

## 10. 验收矩阵（封板硬项，随片细化）

1. 规划器：成员证据（created seq 判据）正确，**global 同样排除切点后对象**；登记后 scope 内新增消息/切点后更新/导入变化均触发 ERR_ERASURE_SCOPE_DRIFT，且**只能撤回重新登记（新 cutoff），不存在同请求确认扩大路径**；无法证明诞生时间→blocking；time_range 永不进入 processing、无 journal、无空 Receipt；未激活库 ERR_ERASURE_REQUIRES_TRIPLE 且零写入。
2. 入向引用：预置 commitment_ref/why_ref/来源引用链，擦除后存活对象无悬挂引用；未知字段引用→blocking；`erasure_references_unlinked` 携带严格 Governance/Redaction Link（仅 request_ref/计数/算法版本）、**不是 linkless**、isLinklessAuditEnvelope 不被绕过；审计事件与任何持久文件中不出现被删目标 ID 哨兵；引用清洗与删除同事务（无悬挂中间态重启）。
3. 对象擦除端口：成功后 raw-materials/proposals/草稿/关联 view-cache 无哨兵，无关对象零改动；非法目标/IO 失败后同实例与重启均为擦除前状态、generation 不推进；无持票调用一律拒绝。
4. 事件闭包：changed 目标逐字节 redacted、信封逐字节未改、审计事件数=changed 且携带 request_ref/alg；redacted 不被导出/导入/备份/归档/full_audit 任一路径复活。
5. 命令墓碑：全局除治理最小台账外全墓碑；范围闭包准确；未归属键默认 blocking、勾选保守策略后全非治理墓碑且 Receipt 记录；重放恒 ERR_CONTENT_ERASED；GC 不扫墓碑。
6. journal/计划体：journal 信封无目标 ID；plan body 加密且 abort/收敛后 DEK 吊销+尽力物理删除；§6.3 恢复矩阵逐格故障注入；"processing 无 journal"必 recovery_required；committing 后 abort 被拒、resume 收敛；prepared abort 回 recorded/withdrawn；committed 后重验失败保持 recovery_required 且 Receipt 不被改成 failed；failed 终止态不可 resume；两个擦除不可并发；strict 信封负向矩阵全 fail-closed。
7. 维护锁与票据：journal 存在时业务写、两类导出、备份创建、模型/上下文发送、清空/重置全部被拒（逐一端口探针）；**同形伪造票据对象（或错误 MAC）被拒**、阶段票据跨阶段挪用被拒、票据跨重启失效须重签、无票据写入被拒；票据不出现在任何文件、日志、IPC、preload、renderer。
8. 备份：journal 后新建备份被拒；批量吊销单次落盘（落盘前崩溃=全未吊销、后=全吊销）；restore 分别命中 KEY_REVOKED/ERASURE_CREDENTIAL；明文旧备份批量删除且造册一致；擦除后新备份不含在范围数据。
9. 归档：全域双 DEK 同时吊销（单 entry 吊销的半成品注入必须被恢复为双吊销或失败，不允许单吊销稳态）；启动核验对 revoked 态判合法、对 active 损坏仍报错；范围重密封后完整性通过、旧内容无哨兵、旧 DEK 解不开旧密文；重密封失败→failed+锁，不出现 partially_completed/解锁；迁移恢复导出对 revoked 关闭。
10. Receipt/证据：永久 Receipt 无 subject_ref/无目标枚举；三域隔离 HMAC 用已知向量锁定，unsigned_receipt 不含 credential.hmac/运行时状态/UI 字段，篡改任一字段即验签失败；证据体密封、evidence_commitment 可验；**hard_delete 完成后 EvidenceBody DEK 立即吊销、密文不可解，Receipt 初始态即 evidence_revoked 且仅凭自身仍可自验**；子集 erasure 证据体保持密封可验；模拟 safeStorage 丢钥得到稳定 key_unavailable 而非损坏；failed 请求无 Receipt。
11. hard_delete 门：缺任一强制组（含证据/计划体处置能力）→ERR_ERASURE_GROUP_UNAVAILABLE 拒绝；子集擦除 UI/Receipt 无"不可恢复"措辞；系统外副本只有边界声明、不影响 completed。
12. 治理自清理：请求完成后按 request_id 定位的 created/updated 事件可擦 body/link 中无 subject_ref/reason 哨兵，永久信封保留；Receipt 治理事件落盘即最小字段；该动作在业务 cutoff 之后仍执行（不受切点排除）。
13. 三 scope 端到端（隔离 userData）：single 不波及其余对象；thread 切点前缀完整级联且新消息触发 drift、只能重新登记；global 同样以 cutoff 为界（切点后数据不在本请求、scope 内切点后写入触发 drift），擦除后成长/工作空间/事件可擦层/备份/归档/quarantine/台账/缓存逐项为空或仅最小骨架，永久信封序列完整可审计。
14. 静态守卫与回归：renderer/preload 无 redact/erase/revoke/票据通道；execute-erasure 仅可信发送者；Browser/Memory/非 triple 全拒绝零写入；全量 vitest、双 tsc、全部既有 verify-m3（含 D2/D3a 全链）绿；bundle 双跑零 diff；行尾纪律不变（kernel 多数 LF、receipt/adapter/main.cjs 等 CRLF 惯例不变）；hardDelete 在 D3b-6 复签前保持 BLOCKED。

## 11. 与既有设计的关系

- 不改 D3a-4 原语事务语义，只落值两个预留字段；原语需扩口时走 D3a-4 变更流程，不在 D3b 绕过。
- 不改 D3a-3-4 激活事务与归档三文件格式；归档吊销/重密封只改 archive-keys entry 状态与（范围擦除时）密文本身，经 D3b-3 独立严格事务与启动核验，不进通用 FileTransaction 白名单。
- 备份"恢复不复活"以 D2 凭证检查 + DEK 吊销为准；v1 不做密文过滤恢复/备份重密封（整库快照，未来有成员清单再议）。
- D1 ErasureRequest Schema 演进集中在 D3b-0（Schema/纯函数）与 D3b-4（终态落值），历史 recorded 请求按缺省兼容并强制重过当前矩阵下限。
- 工厂重置、Web 激活与 redaction、8B 合流、export_generated 正名、time_range 真实执行均为 D3b 之后的独立工作，本设计不预设其实现。
